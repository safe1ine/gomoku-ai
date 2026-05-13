import json
import os
import re
import socket
import sqlite3
import threading
import time
import urllib.error
import urllib.request
import uuid
from datetime import datetime, timezone
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse


ROOT = Path(__file__).parent.resolve()
STATIC_DIR = ROOT / "static"
BOARD_SIZE = 15


def now_iso():
    return datetime.now(timezone.utc).isoformat()


def new_id(prefix):
    return f"{prefix}_{uuid.uuid4().hex[:16]}"


def read_config():
    config_path = Path(os.environ.get("GOMOKU_CONFIG", ROOT / "config" / "default.json"))
    with config_path.open("r", encoding="utf-8") as f:
        config = json.load(f)
    providers = config.get("llm", {}).get("providers", [])
    if not isinstance(providers, list):
        raise ValueError("llm.providers must be an array")
    models = []
    seen = set()
    for provider_index, provider in enumerate(providers):
        provider_type = provider.get("type")
        if provider_type not in {"openai", "anthropic"}:
            raise ValueError(f"Unsupported provider type: {provider_type}")
        for field in ("baseurl", "key", "models"):
            if field not in provider:
                raise ValueError(f"Provider {provider_index} missing field: {field}")
        if not isinstance(provider["models"], list):
            raise ValueError(f"Provider {provider_index} models must be an array")
        for model in provider["models"]:
            model_key = f"{provider_type}:{provider_index}:{model}"
            if model_key in seen:
                raise ValueError(f"Duplicate model: {model_key}")
            seen.add(model_key)
            models.append({
                "id": model_key,
                "display_name": str(model),
                "provider_type": provider_type,
                "provider_index": provider_index,
                "provider_model_id": str(model),
                "baseurl": str(provider["baseurl"]),
                "key": str(provider["key"]),
            })
    if len(models) < 2:
        raise ValueError("At least two models are required")
    config["runtime_models"] = models
    return config


class Store:
    def __init__(self, db_path):
        self.db_path = Path(db_path)
        if not self.db_path.is_absolute():
            self.db_path = ROOT / self.db_path
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self.lock = threading.RLock()
        self.conn = sqlite3.connect(self.db_path, check_same_thread=False)
        self.conn.row_factory = sqlite3.Row
        self.init_schema()

    def execute(self, sql, params=()):
        with self.lock:
            cur = self.conn.execute(sql, params)
            self.conn.commit()
            return cur

    def query(self, sql, params=()):
        with self.lock:
            return [dict(row) for row in self.conn.execute(sql, params).fetchall()]

    def query_one(self, sql, params=()):
        rows = self.query(sql, params)
        return rows[0] if rows else None

    def init_schema(self):
        statements = [
            """
            CREATE TABLE IF NOT EXISTS tournaments (
              id TEXT PRIMARY KEY,
              name TEXT NOT NULL,
              status TEXT NOT NULL,
              total_games INTEGER NOT NULL,
              finished_games INTEGER NOT NULL DEFAULT 0,
              created_at TEXT NOT NULL,
              updated_at TEXT NOT NULL
            )
            """,
            """
            CREATE TABLE IF NOT EXISTS models (
              id TEXT PRIMARY KEY,
              tournament_id TEXT NOT NULL,
              display_name TEXT NOT NULL,
              provider_type TEXT NOT NULL,
              provider_index INTEGER NOT NULL,
              provider_model_id TEXT NOT NULL,
              baseurl TEXT NOT NULL,
              sort_order INTEGER NOT NULL,
              created_at TEXT NOT NULL
            )
            """,
            """
            CREATE TABLE IF NOT EXISTS pairings (
              id TEXT PRIMARY KEY,
              tournament_id TEXT NOT NULL,
              model_a_id TEXT NOT NULL,
              model_b_id TEXT NOT NULL,
              status TEXT NOT NULL,
              games_total INTEGER NOT NULL DEFAULT 5,
              games_finished INTEGER NOT NULL DEFAULT 0,
              model_a_wins INTEGER NOT NULL DEFAULT 0,
              model_b_wins INTEGER NOT NULL DEFAULT 0,
              draws INTEGER NOT NULL DEFAULT 0,
              failures INTEGER NOT NULL DEFAULT 0
            )
            """,
            """
            CREATE TABLE IF NOT EXISTS games (
              id TEXT PRIMARY KEY,
              tournament_id TEXT NOT NULL,
              pairing_id TEXT NOT NULL,
              game_index INTEGER NOT NULL,
              status TEXT NOT NULL,
              black_model_id TEXT NOT NULL,
              white_model_id TEXT NOT NULL,
              current_turn TEXT NOT NULL,
              winner_model_id TEXT,
              result TEXT,
              failure_model_id TEXT,
              failure_reason TEXT,
              invalid_json_count TEXT NOT NULL DEFAULT '{}',
              invalid_move_count TEXT NOT NULL DEFAULT '{}',
              started_at TEXT,
              finished_at TEXT,
              created_at TEXT NOT NULL,
              updated_at TEXT NOT NULL
            )
            """,
            """
            CREATE TABLE IF NOT EXISTS moves (
              id TEXT PRIMARY KEY,
              game_id TEXT NOT NULL,
              move_number INTEGER NOT NULL,
              stone TEXT NOT NULL,
              model_id TEXT NOT NULL,
              x INTEGER NOT NULL,
              y INTEGER NOT NULL,
              decision_ms INTEGER,
              invalid_json_count INTEGER NOT NULL DEFAULT 0,
              invalid_move_count INTEGER NOT NULL DEFAULT 0,
              created_at TEXT NOT NULL,
              UNIQUE(game_id, move_number),
              UNIQUE(game_id, x, y)
            )
            """,
            """
            CREATE TABLE IF NOT EXISTS reasoning_chunks (
              id TEXT PRIMARY KEY,
              game_id TEXT NOT NULL,
              move_number INTEGER NOT NULL,
              model_id TEXT NOT NULL,
              sequence INTEGER NOT NULL,
              content TEXT NOT NULL,
              created_at TEXT NOT NULL,
              UNIQUE(game_id, move_number, model_id, sequence)
            )
            """,
            """
            CREATE TABLE IF NOT EXISTS error_details (
              id TEXT PRIMARY KEY,
              game_id TEXT NOT NULL,
              move_number INTEGER NOT NULL,
              model_id TEXT NOT NULL,
              attempt INTEGER NOT NULL,
              error_type TEXT NOT NULL,
              error_message TEXT NOT NULL,
              raw_output TEXT,
              created_at TEXT NOT NULL
            )
            """,
            """
            CREATE TABLE IF NOT EXISTS model_stats (
              id TEXT PRIMARY KEY,
              tournament_id TEXT NOT NULL,
              model_id TEXT NOT NULL,
              wins INTEGER NOT NULL DEFAULT 0,
              losses INTEGER NOT NULL DEFAULT 0,
              draws INTEGER NOT NULL DEFAULT 0,
              failures INTEGER NOT NULL DEFAULT 0,
              points REAL NOT NULL DEFAULT 0,
              win_rate REAL NOT NULL DEFAULT 0,
              avg_moves REAL,
              avg_decision_ms REAL,
              updated_at TEXT NOT NULL,
              UNIQUE(tournament_id, model_id)
            )
            """,
        ]
        with self.lock:
            for statement in statements:
                self.conn.execute(statement)
            self.conn.commit()


class GomokuEngine:
    @staticmethod
    def board_from_moves(moves):
        board = [[None for _ in range(BOARD_SIZE)] for _ in range(BOARD_SIZE)]
        for move in moves:
            board[move["y"]][move["x"]] = move["stone"]
        return board

    @staticmethod
    def legal_moves(board):
        return [{"x": x, "y": y} for y in range(BOARD_SIZE) for x in range(BOARD_SIZE) if board[y][x] is None]

    @staticmethod
    def validate(board, x, y):
        return isinstance(x, int) and isinstance(y, int) and 0 <= x < BOARD_SIZE and 0 <= y < BOARD_SIZE and board[y][x] is None

    @staticmethod
    def winner(board, x, y, stone):
        directions = [(1, 0), (0, 1), (1, 1), (1, -1)]
        for dx, dy in directions:
            count = 1
            for sign in (1, -1):
                nx, ny = x + dx * sign, y + dy * sign
                while 0 <= nx < BOARD_SIZE and 0 <= ny < BOARD_SIZE and board[ny][nx] == stone:
                    count += 1
                    nx += dx * sign
                    ny += dy * sign
            if count >= 5:
                return True
        return False


class LlmClient:
    def __init__(self, config):
        self.timeout = config.get("scheduler", {}).get("moveTimeoutMs", 60000) / 1000
        llm_config = config.get("llm", {})
        self.openai_reasoning_effort = llm_config.get("openaiReasoningEffort", "medium")
        if self.openai_reasoning_effort not in {"low", "medium", "high"}:
            raise ValueError("llm.openaiReasoningEffort must be low, medium, or high")
        self.anthropic_compat_max_tokens = int(llm_config.get("anthropicCompatMaxTokens", 32768))
        self.anthropic_compat_thinking_budget_tokens = int(llm_config.get("anthropicCompatThinkingBudgetTokens", 8192))

    def choose_move(self, model, prompt, board, legal_moves, on_chunk=None):
        if model["provider_type"] == "openai":
            return self.call_openai(model, prompt, on_chunk)
        return self.call_anthropic(model, prompt, on_chunk)

    def validate_models(self, models):
        errors = []
        board = [[None for _ in range(BOARD_SIZE)] for _ in range(BOARD_SIZE)]
        legal = [{"x": 7, "y": 7}]
        prompt = 'Connectivity check for Gomoku AI. Return only JSON: {"x": 7, "y": 7}. No explanation.'
        for model in models:
            if model["key"] in {"", "xxx", "replace-with-secret"} or model["baseurl"] in {"", "xxx"}:
                errors.append(f"{model['id']}: baseurl/key is placeholder")
                continue
            try:
                move, _ = self.choose_move(model, prompt, board, legal)
                if move != {"x": 7, "y": 7}:
                    errors.append(f"{model['id']}: connectivity response returned invalid move {move}")
            except Exception as exc:
                errors.append(f"{model['id']}: {exc}")
        if errors:
            raise RuntimeError("LLM connectivity check failed:\n" + "\n".join(errors))

    def call_json(self, url, headers, payload):
        data = json.dumps(payload).encode("utf-8")
        req = urllib.request.Request(url, data=data, headers=headers, method="POST")
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                return json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as exc:
            body = exc.read().decode("utf-8", "replace")
            raise RuntimeError(f"HTTP {exc.code}: {body[:800]}") from exc
        except (TimeoutError, socket.timeout) as exc:
            raise ModelRequestTimeoutError("The read operation timed out") from exc
        except urllib.error.URLError as exc:
            if isinstance(exc.reason, (TimeoutError, socket.timeout)):
                raise ModelRequestTimeoutError("The read operation timed out") from exc
            raise

    def _stream_request(self, url, headers, payload):
        data = json.dumps(payload).encode("utf-8")
        req = urllib.request.Request(url, data=data, headers=headers, method="POST")
        try:
            resp = urllib.request.urlopen(req, timeout=self.timeout)
        except urllib.error.HTTPError as exc:
            body = exc.read().decode("utf-8", "replace")
            raise RuntimeError(f"HTTP {exc.code}: {body[:800]}") from exc
        except (TimeoutError, socket.timeout) as exc:
            raise ModelRequestTimeoutError("The read operation timed out") from exc
        except urllib.error.URLError as exc:
            if isinstance(exc.reason, (TimeoutError, socket.timeout)):
                raise ModelRequestTimeoutError("The read operation timed out") from exc
            raise
        return resp

    def call_openai(self, model, prompt, on_chunk=None):
        url = model["baseurl"].rstrip("/") + "/responses"
        if on_chunk is None:
            payload = {
                "model": model["provider_model_id"],
                "stream": False,
                "reasoning": {"effort": self.openai_reasoning_effort},
                "input": prompt,
            }
            headers = {"Authorization": f"Bearer {model['key']}", "Content-Type": "application/json"}
            data = self.call_json(url, headers, payload)
            text = extract_openai_response_text(data)
            return parse_move_text(text), text
        payload = {
            "model": model["provider_model_id"],
            "stream": True,
            "reasoning": {"effort": self.openai_reasoning_effort},
            "input": prompt,
        }
        headers = {"Authorization": f"Bearer {model['key']}", "Content-Type": "application/json"}
        resp = self._stream_request(url, headers, payload)
        reasoning_parts = []
        text_parts = []
        try:
            for line in resp:
                line = line.decode("utf-8", "replace").strip()
                if not line.startswith("data:"):
                    continue
                payload_str = line[5:].lstrip()
                if payload_str == "[DONE]":
                    break
                try:
                    evt = json.loads(payload_str)
                except json.JSONDecodeError:
                    continue
                etype = evt.get("type", "")
                if etype == "response.reasoning_summary_text.delta":
                    delta = evt.get("delta", "")
                    if delta:
                        reasoning_parts.append(delta)
                        on_chunk("reasoning", delta)
                elif etype == "response.output_text.delta":
                    delta = evt.get("delta", "")
                    if delta:
                        text_parts.append(delta)
                        on_chunk("text", delta)
                elif etype == "response.reasoning_summary_part.done":
                    pass
                elif etype == "response.output_text.done":
                    pass
                elif etype == "response.completed":
                    rd = evt.get("response", {})
                    if not text_parts:
                        text_parts.append(extract_openai_response_text(rd))
                    if not reasoning_parts:
                        for item in rd.get("output", []) or []:
                            for c in item.get("content", []) or []:
                                if isinstance(c, dict) and c.get("type") == "reasoning_summary":
                                    for p in c.get("summary", []) or []:
                                        t = p.get("text", "")
                                        if t:
                                            reasoning_parts.append(t)
                                            on_chunk("reasoning", t)
        except (TimeoutError, socket.timeout) as exc:
            raise ModelRequestTimeoutError("The read operation timed out") from exc
        full_text = "".join(text_parts) if text_parts else "".join(reasoning_parts)
        return parse_move_text(full_text), full_text

    def call_anthropic(self, model, prompt, on_chunk=None):
        url = model["baseurl"].rstrip("/") + "/v1/messages"
        headers = {
            "x-api-key": model["key"],
            "anthropic-version": "2023-06-01",
            "Content-Type": "application/json",
        }
        if on_chunk is None:
            payload = {
                "model": model["provider_model_id"],
                "stream": False,
                "max_tokens": self.anthropic_compat_max_tokens,
                "thinking": {"type": "enabled"},
                "messages": [{"role": "user", "content": prompt}],
            }
            data = self.call_json(url, headers, payload)
            text = "\n".join(block.get("text", "") for block in data.get("content", []) if block.get("type") == "text")
            return parse_move_text(text), text
        payload = {
            "model": model["provider_model_id"],
            "stream": True,
            "max_tokens": self.anthropic_compat_max_tokens,
            "thinking": {"type": "enabled", "budget_tokens": self.anthropic_compat_thinking_budget_tokens},
            "messages": [{"role": "user", "content": prompt}],
        }
        resp = self._stream_request(url, headers, payload)
        reasoning_parts = []
        text_parts = []
        try:
            for line in resp:
                line = line.decode("utf-8", "replace").strip()
                if not line.startswith("data:"):
                    continue
                payload_str = line[5:].lstrip()
                try:
                    evt = json.loads(payload_str)
                except json.JSONDecodeError:
                    continue
                etype = evt.get("type", "")
                if etype == "content_block_delta":
                    delta = evt.get("delta", {})
                    dtype = delta.get("type", "")
                    if dtype == "thinking_delta":
                        t = delta.get("thinking", "")
                        if t:
                            reasoning_parts.append(t)
                            on_chunk("reasoning", t)
                    elif dtype == "text_delta":
                        t = delta.get("text", "")
                        if t:
                            text_parts.append(t)
                            on_chunk("text", t)
        except (TimeoutError, socket.timeout) as exc:
            raise ModelRequestTimeoutError("The read operation timed out") from exc
        full_text = "".join(text_parts)
        return parse_move_text(full_text), full_text


def extract_openai_response_text(data):
    texts = []
    if data.get("output_text"):
        texts.append(data["output_text"])
    for item in data.get("output", []) or []:
        for content in item.get("content", []) or []:
            if isinstance(content, dict):
                text = content.get("text") or content.get("output_text")
                if text:
                    texts.append(text)
    if texts:
        return "\n".join(texts)
    return json.dumps(data)


class MoveParseError(ValueError):
    def __init__(self, message, raw_output):
        super().__init__(message)
        self.raw_output = raw_output


class EmptyMoveResponseError(ValueError):
    def __init__(self, raw_output):
        super().__init__("AI response is empty")
        self.raw_output = raw_output


class ModelRequestTimeoutError(TimeoutError):
    pass


def parse_move_text(text):
    if not text.strip():
        raise EmptyMoveResponseError(text)
    match = re.search(r"\{\s*\"x\"\s*:\s*(-?\d+)\s*,\s*\"y\"\s*:\s*(-?\d+)\s*\}", text)
    if match:
        return {"x": int(match.group(1)), "y": int(match.group(2))}
    raise MoveParseError("AI response does not contain move JSON", text)


class App:
    def __init__(self, config):
        self.config = config
        self.store = Store(config.get("database", {}).get("path", "./data/gomoku.sqlite"))
        self.llm = LlmClient(config)
        self.models = config["runtime_models"]
        self.max_concurrent = int(config.get("scheduler", {}).get("maxConcurrentGames", 10))
        self.games_per_pairing = int(config.get("scheduler", {}).get("gamesPerPairing", 10))
        self.retry_times = int(config.get("scheduler", {}).get("retryInvalidMoveTimes", 1))
        self.running_games = set()
        self.running_lock = threading.Lock()
        self.stop_event = threading.Event()
        self.tournament_id = self.create_or_restore_tournament()
        self.sync_models_with_config()
        self.reset_running_games()
        self.scheduler_thread = threading.Thread(target=self.scheduler_loop, daemon=True)
        self.scheduler_thread.start()

    def create_or_restore_tournament(self):
        existing = self.store.query_one("SELECT * FROM tournaments ORDER BY created_at DESC LIMIT 1")
        if existing:
            return existing["id"]
        tournament_id = new_id("tour")
        ts = now_iso()
        self.store.execute(
            "INSERT INTO tournaments(id,name,status,total_games,finished_games,created_at,updated_at) VALUES(?,?,?,?,?,?,?)",
            (tournament_id, "AI Gomoku Tournament", "running", 0, 0, ts, ts),
        )
        return tournament_id

    def sync_models_with_config(self):
        ts = now_iso()
        expected = {model["id"]: (index, model) for index, model in enumerate(self.models)}
        existing = self.store.query("SELECT * FROM models WHERE tournament_id=?", (self.tournament_id,))
        existing_ids = {model["id"] for model in existing}
        expected_ids = set(expected)
        removed_ids = existing_ids - expected_ids
        if removed_ids:
            placeholders = ",".join("?" for _ in removed_ids)
            removed_args = list(removed_ids)
            pairings = self.store.query(
                f"SELECT id FROM pairings WHERE tournament_id=? AND (model_a_id IN ({placeholders}) OR model_b_id IN ({placeholders}))",
                [self.tournament_id] + removed_args + removed_args,
            )
            pairing_ids = [pairing["id"] for pairing in pairings]
            if pairing_ids:
                pairing_placeholders = ",".join("?" for _ in pairing_ids)
                games = self.store.query(f"SELECT id FROM games WHERE pairing_id IN ({pairing_placeholders})", pairing_ids)
                game_ids = [game["id"] for game in games]
                if game_ids:
                    game_placeholders = ",".join("?" for _ in game_ids)
                    self.store.execute(f"DELETE FROM error_details WHERE game_id IN ({game_placeholders})", game_ids)
                    self.store.execute(f"DELETE FROM reasoning_chunks WHERE game_id IN ({game_placeholders})", game_ids)
                    self.store.execute(f"DELETE FROM moves WHERE game_id IN ({game_placeholders})", game_ids)
                    self.store.execute(f"DELETE FROM games WHERE id IN ({game_placeholders})", game_ids)
                self.store.execute(f"DELETE FROM pairings WHERE id IN ({pairing_placeholders})", pairing_ids)
            self.store.execute(f"DELETE FROM model_stats WHERE tournament_id=? AND model_id IN ({placeholders})", [self.tournament_id] + removed_args)
            self.store.execute(f"DELETE FROM models WHERE tournament_id=? AND id IN ({placeholders})", [self.tournament_id] + removed_args)
        for model_id, (index, model) in expected.items():
            exists = self.store.query_one("SELECT id FROM models WHERE tournament_id=? AND id=?", (self.tournament_id, model_id))
            if exists:
                self.store.execute(
                    "UPDATE models SET display_name=?, provider_type=?, provider_index=?, provider_model_id=?, baseurl=?, sort_order=? WHERE tournament_id=? AND id=?",
                    (model["display_name"], model["provider_type"], model["provider_index"], model["provider_model_id"], model["baseurl"], index, self.tournament_id, model_id),
                )
            else:
                self.store.execute(
                    "INSERT INTO models(id,tournament_id,display_name,provider_type,provider_index,provider_model_id,baseurl,sort_order,created_at) VALUES(?,?,?,?,?,?,?,?,?)",
                    (model_id, self.tournament_id, model["display_name"], model["provider_type"], model["provider_index"], model["provider_model_id"], model["baseurl"], index, ts),
                )
        self.ensure_games_per_pairing(self.tournament_id)
        self.update_stats()
        self.update_tournament_status()

    def ensure_games_per_pairing(self, tournament_id):
        ts = now_iso()
        models = self.store.query("SELECT * FROM models WHERE tournament_id=? ORDER BY sort_order", (tournament_id,))
        for a in models:
            for b in models:
                if a["id"] == b["id"]:
                    continue
                existing = self.store.query_one(
                    "SELECT * FROM pairings WHERE tournament_id=? AND model_a_id=? AND model_b_id=?",
                    (tournament_id, a["id"], b["id"]),
                )
                if existing:
                    continue
                pairing_id = new_id("pair")
                self.store.execute(
                    "INSERT INTO pairings(id,tournament_id,model_a_id,model_b_id,status,games_total,games_finished) VALUES(?,?,?,?,?,?,?)",
                    (pairing_id, tournament_id, a["id"], b["id"], "waiting", self.games_per_pairing, 0),
                )
                for game_index in range(self.games_per_pairing):
                    self.store.execute(
                        "INSERT INTO games(id,tournament_id,pairing_id,game_index,status,black_model_id,white_model_id,current_turn,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
                        (new_id("game"), tournament_id, pairing_id, game_index + 1, "waiting", a["id"], b["id"], "black", ts, ts),
                    )
        pairings = self.store.query("SELECT * FROM pairings WHERE tournament_id=?", (tournament_id,))
        for pairing in pairings:
            self.store.execute(
                "UPDATE games SET black_model_id=?, white_model_id=?, updated_at=? WHERE pairing_id=? AND status='waiting'",
                (pairing["model_a_id"], pairing["model_b_id"], ts, pairing["id"]),
            )
            games = self.store.query("SELECT * FROM games WHERE pairing_id=? ORDER BY game_index", (pairing["id"],))
            existing_count = len(games)
            if existing_count < self.games_per_pairing:
                for game_index in range(existing_count, self.games_per_pairing):
                    self.store.execute(
                        "INSERT INTO games(id,tournament_id,pairing_id,game_index,status,black_model_id,white_model_id,current_turn,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
                        (new_id("game"), tournament_id, pairing["id"], game_index + 1, "waiting", pairing["model_a_id"], pairing["model_b_id"], "black", ts, ts),
                    )
            self.store.execute("UPDATE pairings SET games_total=? WHERE id=?", (self.games_per_pairing, pairing["id"]))
            self.recompute_pairing(pairing["id"])
        total = self.store.query_one("SELECT COUNT(*) AS c FROM games WHERE tournament_id=?", (tournament_id,))["c"]
        self.store.execute("UPDATE tournaments SET total_games=?, status='running', updated_at=? WHERE id=?", (total, ts, tournament_id))

    def reset_running_games(self):
        self.store.execute("UPDATE games SET status='waiting', started_at=NULL WHERE status='running'")
        self.store.execute("UPDATE pairings SET status='waiting' WHERE status='running'")

    def scheduler_loop(self):
        while not self.stop_event.is_set():
            with self.running_lock:
                active = set()
                for gid in self.running_games:
                    row = self.store.query_one("SELECT status FROM games WHERE id=?", (gid,))
                    if row and row.get("status") == "running":
                        active.add(gid)
                self.running_games = active
                available = self.max_concurrent - len(self.running_games)
            if available > 0:
                games = self.store.query(
                    "SELECT * FROM games WHERE tournament_id=? AND status='waiting' ORDER BY RANDOM() LIMIT ?",
                    (self.tournament_id, available),
                )
                for game in games:
                    claimed_at = now_iso()
                    self.store.execute(
                        "UPDATE games SET status='running', started_at=?, updated_at=? WHERE id=? AND status='waiting'",
                        (claimed_at, claimed_at, game["id"]),
                    )
                    with self.running_lock:
                        self.running_games.add(game["id"])
                    threading.Thread(target=self.run_game, args=(game["id"],), daemon=True).start()
            self.update_stats()
            self.update_tournament_status()
            time.sleep(0.5)

    def run_game(self, game_id):
        ts = now_iso()
        game = self.store.query_one("SELECT * FROM games WHERE id=?", (game_id,))
        if not game or game["status"] != "running":
            return
        if not game["started_at"]:
            self.store.execute("UPDATE games SET started_at=?, updated_at=? WHERE id=?", (ts, ts, game_id))
        self.store.execute("UPDATE pairings SET status='running' WHERE id=?", (game["pairing_id"],))
        total_invalid_json = {}
        total_invalid_move = {}
        try:
            while True:
                game = self.store.query_one("SELECT * FROM games WHERE id=?", (game_id,))
                moves = self.store.query("SELECT * FROM moves WHERE game_id=? ORDER BY move_number", (game_id,))
                board = GomokuEngine.board_from_moves(moves)
                legal = GomokuEngine.legal_moves(board)
                if not legal:
                    self.finish_game(game, "draw", None, None, None)
                    return
                stone = game["current_turn"]
                model_id = game["black_model_id"] if stone == "black" else game["white_model_id"]
                model = self.model_by_id(model_id)
                move_number = len(moves) + 1
                self.store.execute("DELETE FROM reasoning_chunks WHERE game_id=? AND move_number=?", (game_id, move_number))
                rsn_id = new_id("rsn")
                rsn_content = [""]
                def on_chunk(ctype, delta):
                    rsn_content[0] += delta
                    self.store.execute(
                        "INSERT OR REPLACE INTO reasoning_chunks(id,game_id,move_number,model_id,sequence,content,created_at) VALUES(?,?,?,?,?,?,?)",
                        (rsn_id, game_id, move_number, model_id, 0, rsn_content[0], now_iso()),
                    )
                decision_start = time.time()
                move, reason, inv_json, inv_move = self.ask_model_with_retry(model, stone, board, moves, legal, game, move_number, on_chunk)
                if inv_json:
                    total_invalid_json[model_id] = total_invalid_json.get(model_id, 0) + inv_json
                if inv_move:
                    total_invalid_move[model_id] = total_invalid_move.get(model_id, 0) + inv_move
                self.store.execute(
                    "UPDATE games SET invalid_json_count=?, invalid_move_count=?, updated_at=? WHERE id=?",
                    (json.dumps(total_invalid_json), json.dumps(total_invalid_move), now_iso(), game_id),
                )
                decision_ms = int((time.time() - decision_start) * 1000)
                x, y = move["x"], move["y"]
                self.store.execute(
                    "INSERT INTO moves(id,game_id,move_number,stone,model_id,x,y,decision_ms,invalid_json_count,invalid_move_count,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
                    (new_id("move"), game_id, move_number, stone, model_id, x, y, decision_ms, inv_json, inv_move, now_iso()),
                )
                board[y][x] = stone
                if GomokuEngine.winner(board, x, y, stone):
                    result = "black_win" if stone == "black" else "white_win"
                    self.finish_game(game, result, model_id, None, None)
                    return
                next_turn = "white" if stone == "black" else "black"
                self.store.execute("UPDATE games SET current_turn=?, updated_at=? WHERE id=?", (next_turn, now_iso(), game_id))
        except Exception as exc:
            game = self.store.query_one("SELECT * FROM games WHERE id=?", (game_id,))
            failure_model = game["black_model_id"] if game and game["current_turn"] == "black" else game["white_model_id"] if game else None
            self.finish_game(game, "failed", None, failure_model, str(exc))
        finally:
            with self.running_lock:
                self.running_games.discard(game_id)

    def ask_model_with_retry(self, model, stone, board, moves, legal, game, move_number, on_chunk=None):
        last_error = None
        invalid_json = 0
        invalid_move = 0
        for attempt in range(self.retry_times + 1):
            prompt = self.build_prompt(model, stone, board, moves, legal, game, last_error)
            attempt_output = [""]
            def capture_chunk(ctype, delta):
                attempt_output[0] += delta
                if on_chunk:
                    on_chunk(ctype, delta)
            try:
                move, reason = self.llm.choose_move(model, prompt, board, legal, capture_chunk)
                if GomokuEngine.validate(board, move.get("x"), move.get("y")):
                    return move, reason, invalid_json, invalid_move
                invalid_move += 1
                last_error = f"Invalid move: {move}"
                self.record_error_detail(game["id"], move_number, model["id"], attempt + 1, "invalid_move", last_error, json.dumps(move, ensure_ascii=False))
            except MoveParseError as exc:
                invalid_json += 1
                last_error = str(exc)
                self.record_error_detail(game["id"], move_number, model["id"], attempt + 1, "invalid_json", last_error, exc.raw_output or attempt_output[0])
            except EmptyMoveResponseError as exc:
                last_error = str(exc)
                self.record_error_detail(game["id"], move_number, model["id"], attempt + 1, "empty_response", last_error, exc.raw_output or attempt_output[0])
            except ModelRequestTimeoutError as exc:
                last_error = str(exc)
                self.record_error_detail(game["id"], move_number, model["id"], attempt + 1, "timeout", last_error, attempt_output[0])
            except Exception as exc:
                invalid_json += 1
                last_error = str(exc)
                self.record_error_detail(game["id"], move_number, model["id"], attempt + 1, "request_error", last_error, attempt_output[0])
        raise ValueError(last_error or "AI failed to return legal move")

    def record_error_detail(self, game_id, move_number, model_id, attempt, error_type, error_message, raw_output):
        self.store.execute(
            "INSERT INTO error_details(id,game_id,move_number,model_id,attempt,error_type,error_message,raw_output,created_at) VALUES(?,?,?,?,?,?,?,?,?)",
            (new_id("err"), game_id, move_number, model_id, attempt, error_type, error_message, raw_output or "", now_iso()),
        )

    def build_prompt(self, model, stone, board, moves, legal, game, last_error=None):
        rows = []
        for row in board:
            rows.append("".join("." if cell is None else "B" if cell == "black" else "W" for cell in row))
        color_name = "黑棋" if stone == "black" else "白棋"
        history = [f"{m['move_number']}. {m['stone'].upper()} {m['model_id']} 落子 ({m['x']}, {m['y']})" for m in moves]
        parts = [
            "你正在下 15x15 五子棋。",
            "规则：黑棋先手；横向、纵向或对角线连续五子即获胜；不使用禁手规则。",
            f"你执{color_name}，棋子标记为 {stone.upper()}。",
            "请尽量减少思考过程输出，只保留必要判断；不要展开长篇分析。",
            "最终回复必须只包含一个严格 JSON 对象，不要包含解释、Markdown、代码块或任何额外文本。",
            "JSON 只能包含两个字段，字段顺序必须为 x 后 y，字段名必须使用英文双引号，字段值必须是整数。",
            "唯一有效格式示例：{\"x\": 7, \"y\": 7}",
            "棋盘坐标使用从 0 开始的索引：x 表示列，y 表示行。B 表示黑子，W 表示白子，. 表示空位。",
            "当前棋盘如下，行顺序为 y=0 到 y=14：",
            "\n".join(rows),
            "历史落子：",
            "\n".join(history) if history else "暂无历史落子。",
        ]
        if last_error:
            parts.append(f"上一次回复无效：{last_error}。请重新选择一个空位落子，并严格按指定 JSON 格式返回。")
        parts.append('请只返回下一步落子的严格 JSON：{"x": number, "y": number}')
        return "\n\n".join(parts)

    def finish_game(self, game, result, winner_model_id, failure_model_id, failure_reason):
        if not game:
            return
        ts = now_iso()
        self.store.execute(
            "UPDATE games SET status='finished', result=?, winner_model_id=?, failure_model_id=?, failure_reason=?, finished_at=?, updated_at=? WHERE id=?",
            (result, winner_model_id, failure_model_id, failure_reason, ts, ts, game["id"]),
        )
        self.recompute_pairing(game["pairing_id"])

    def recompute_pairing(self, pairing_id):
        pairing = self.store.query_one("SELECT * FROM pairings WHERE id=?", (pairing_id,))
        games = self.store.query("SELECT * FROM games WHERE pairing_id=?", (pairing_id,))
        a_wins = b_wins = draws = failures = finished = 0
        for game in games:
            if game["status"] != "finished":
                continue
            finished += 1
            if game["result"] == "draw":
                draws += 1
            elif game["result"] == "failed":
                failures += 1
            elif game["winner_model_id"] == pairing["model_a_id"]:
                a_wins += 1
            elif game["winner_model_id"] == pairing["model_b_id"]:
                b_wins += 1
        status = "finished" if finished == self.games_per_pairing else "running" if any(g["status"] == "running" for g in games) else "waiting"
        self.store.execute(
            "UPDATE pairings SET status=?,games_finished=?,model_a_wins=?,model_b_wins=?,draws=?,failures=? WHERE id=?",
            (status, finished, a_wins, b_wins, draws, failures, pairing_id),
        )

    def update_stats(self):
        models = self.store.query("SELECT * FROM models WHERE tournament_id=? ORDER BY sort_order", (self.tournament_id,))
        games = self.store.query("SELECT * FROM games WHERE tournament_id=? AND status='finished'", (self.tournament_id,))
        moves = self.store.query("SELECT m.* FROM moves m JOIN games g ON g.id=m.game_id WHERE g.tournament_id=?", (self.tournament_id,))
        moves_by_game = {}
        for move in moves:
            moves_by_game.setdefault(move["game_id"], []).append(move)
        by_model = {m["id"]: {"wins": 0, "losses": 0, "draws": 0, "failures": 0, "decision": []} for m in models}
        points_by_model = {m["id"]: 0.0 for m in models}
        for game in games:
            black, white = game["black_model_id"], game["white_model_id"]
            total_moves = len(moves_by_game.get(game["id"], []))
            if game["result"] == "draw":
                by_model[black]["draws"] += 1
                by_model[white]["draws"] += 1
                points_by_model[black] += 10
                points_by_model[white] += 10
            elif game["result"] == "failed":
                loser = game["failure_model_id"]
                if loser in by_model:
                    by_model[loser]["failures"] += 1
            elif game["winner_model_id"]:
                winner = game["winner_model_id"]
                loser = white if winner == black else black
                by_model[winner]["wins"] += 1
                by_model[loser]["losses"] += 1
                if winner == black:
                    points_by_model[winner] += 15
                else:
                    points_by_model[winner] += 20
                loser_is_black = loser == black
                offset = 5 if loser_is_black else 0
                if total_moves <= 15 + offset:
                    pass
                elif total_moves <= 20 + offset:
                    points_by_model[loser] += 1
                elif total_moves <= 24 + offset:
                    points_by_model[loser] += 2
                elif total_moves <= 28 + offset:
                    points_by_model[loser] += 3
                elif total_moves <= 30 + offset:
                    points_by_model[loser] += 4
                else:
                    points_by_model[loser] += 5
            try:
                ij = json.loads(game.get("invalid_json_count") or "{}")
            except (json.JSONDecodeError, TypeError):
                ij = {}
            try:
                im = json.loads(game.get("invalid_move_count") or "{}")
            except (json.JSONDecodeError, TypeError):
                im = {}
            for mid in (black, white):
                penalty = ij.get(mid, 0) * 5 + im.get(mid, 0) * 3
                if penalty and mid in points_by_model:
                    points_by_model[mid] -= penalty
        for move in moves:
            by_model[move["model_id"]]["decision"].append(move.get("decision_ms") or 0)
        for model in models:
            stat = by_model[model["id"]]
            total = stat["wins"] + stat["losses"] + stat["draws"]
            points = points_by_model[model["id"]]
            win_rate = points / total if total else 0
            avg_decision = sum(stat["decision"]) / len(stat["decision"]) if stat["decision"] else None
            self.store.execute(
                "INSERT OR REPLACE INTO model_stats(id,tournament_id,model_id,wins,losses,draws,failures,points,win_rate,avg_decision_ms,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
                (new_id("stat"), self.tournament_id, model["id"], stat["wins"], stat["losses"], stat["draws"], stat["failures"], points, win_rate, avg_decision, now_iso()),
            )

    def update_tournament_status(self):
        total = self.store.query_one("SELECT COUNT(*) AS c FROM games WHERE tournament_id=?", (self.tournament_id,))["c"]
        finished = self.store.query_one("SELECT COUNT(*) AS c FROM games WHERE tournament_id=? AND status='finished'", (self.tournament_id,))["c"]
        status = "finished" if total and finished == total else "running"
        self.store.execute("UPDATE tournaments SET status=?, total_games=?, finished_games=?, updated_at=? WHERE id=?", (status, total, finished, now_iso(), self.tournament_id))

    def model_by_id(self, model_id):
        for model in self.models:
            if model["id"] == model_id:
                return model
        row = self.store.query_one("SELECT * FROM models WHERE id=?", (model_id,))
        if not row:
            raise ValueError(f"Unknown model {model_id}")
        provider = self.config["llm"]["providers"][row["provider_index"]]
        return {**row, "key": provider["key"], "provider_type": provider["type"]}

    def dashboard(self):
        tournament = self.store.query_one("SELECT * FROM tournaments WHERE id=?", (self.tournament_id,))
        models = self.store.query("SELECT * FROM models WHERE tournament_id=? ORDER BY sort_order", (self.tournament_id,))
        stats = self.store.query("SELECT * FROM model_stats WHERE tournament_id=?", (self.tournament_id,))
        pairings = self.store.query("SELECT * FROM pairings WHERE tournament_id=?", (self.tournament_id,))
        games = self.store.query("SELECT id,tournament_id,pairing_id,game_index,status,black_model_id,white_model_id,current_turn,winner_model_id,result,failure_model_id,invalid_json_count,invalid_move_count FROM games WHERE tournament_id=?", (self.tournament_id,))
        moves = self.store.query("SELECT game_id, COUNT(*) AS total_moves FROM moves GROUP BY game_id")
        move_count_map = {m["game_id"]: m["total_moves"] for m in moves}
        for g in games:
            g["total_moves"] = move_count_map.get(g["id"], 0)
        return {"tournament": tournament, "models": models, "stats": stats, "pairings": pairings, "games": games}

    def pairing(self, pairing_id):
        pairing = self.store.query_one("SELECT * FROM pairings WHERE id=?", (pairing_id,))
        games = self.store.query("SELECT * FROM games WHERE pairing_id=? ORDER BY game_index", (pairing_id,))
        return {"pairing": pairing, "games": games}

    def game_detail(self, game_id):
        game = self.store.query_one("SELECT * FROM games WHERE id=?", (game_id,))
        moves = self.store.query("SELECT * FROM moves WHERE game_id=? ORDER BY move_number", (game_id,))
        raw = self.store.query("SELECT move_number, model_id, content FROM reasoning_chunks WHERE game_id=? ORDER BY move_number", (game_id,))
        errors = self.store.query("SELECT * FROM error_details WHERE game_id=? ORDER BY created_at, move_number, attempt", (game_id,))
        merged = {}
        for r in raw:
            key = (r["move_number"], r["model_id"])
            if key in merged:
                merged[key]["content"] += r["content"]
            else:
                merged[key] = {"move_number": r["move_number"], "model_id": r["model_id"], "content": r["content"]}
        reasoning = sorted(merged.values(), key=lambda v: v["move_number"])
        return {"game": game, "moves": moves, "reasoning": reasoning, "errors": errors, "models": self.store.query("SELECT * FROM models WHERE tournament_id=?", (self.tournament_id,))}

    def retry_game(self, game_id):
        game = self.store.query_one("SELECT * FROM games WHERE id=?", (game_id,))
        if not game:
            raise ValueError("Game not found")
        if game["status"] == "running":
            raise ValueError("Running game cannot be retried")
        ts = now_iso()
        self.store.execute("DELETE FROM moves WHERE game_id=?", (game_id,))
        self.store.execute("DELETE FROM reasoning_chunks WHERE game_id=?", (game_id,))
        self.store.execute("DELETE FROM error_details WHERE game_id=?", (game_id,))
        self.store.execute(
            "UPDATE games SET status='waiting', current_turn='black', winner_model_id=NULL, result=NULL, failure_model_id=NULL, failure_reason=NULL, started_at=NULL, finished_at=NULL, updated_at=? WHERE id=?",
            (ts, game_id),
        )
        self.recompute_pairing(game["pairing_id"])
        self.update_stats()
        self.update_tournament_status()
        return self.game_detail(game_id)

    def continue_game(self, game_id):
        game = self.store.query_one("SELECT * FROM games WHERE id=?", (game_id,))
        if not game:
            raise ValueError("Game not found")
        if game["status"] == "running":
            raise ValueError("Running game cannot be continued")
        if game["result"] != "failed":
            raise ValueError("Only failed games can be continued")
        ts = now_iso()
        self.store.execute(
            "UPDATE games SET status='waiting', result=NULL, winner_model_id=NULL, failure_model_id=NULL, failure_reason=NULL, finished_at=NULL, updated_at=? WHERE id=?",
            (ts, game_id),
        )
        self.recompute_pairing(game["pairing_id"])
        self.update_stats()
        self.update_tournament_status()
        return self.game_detail(game_id)

    def continue_failed_games(self):
        games = self.store.query("SELECT id FROM games WHERE tournament_id=? AND result='failed' AND status!='running'", (self.tournament_id,))
        changed = 0
        for game in games:
            self.continue_game(game["id"])
            changed += 1
        return {"updated": changed}

    def retry_failed_games(self):
        games = self.store.query("SELECT id FROM games WHERE tournament_id=? AND result='failed' AND status!='running'", (self.tournament_id,))
        changed = 0
        for game in games:
            self.retry_game(game["id"])
            changed += 1
        return {"updated": changed}


CONFIG = read_config()
APP = App(CONFIG)


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(STATIC_DIR), **kwargs)

    def send_json(self, data, status=200):
        body = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        path = urlparse(self.path).path
        if path == "/api/dashboard":
            return self.send_json(APP.dashboard())
        if path == "/api/models":
            return self.send_json({"models": APP.store.query("SELECT * FROM models WHERE tournament_id=? ORDER BY sort_order", (APP.tournament_id,))})
        if path.startswith("/api/pairings/"):
            return self.send_json(APP.pairing(path.split("/")[-1]))
        if path.startswith("/api/games/"):
            return self.send_json(APP.game_detail(path.split("/")[-1]))
        if path == "/game" or path == "/dashboard" or path == "/":
            self.path = "/index.html"
        return super().do_GET()

    def do_POST(self):
        path = urlparse(self.path).path
        if path == "/api/errors/continue":
            try:
                return self.send_json(APP.continue_failed_games())
            except ValueError as exc:
                return self.send_json({"error": str(exc)}, 400)
        if path == "/api/errors/retry":
            try:
                return self.send_json(APP.retry_failed_games())
            except ValueError as exc:
                return self.send_json({"error": str(exc)}, 400)
        if path.startswith("/api/games/") and path.endswith("/retry"):
            game_id = path.split("/")[-2]
            try:
                return self.send_json(APP.retry_game(game_id))
            except ValueError as exc:
                return self.send_json({"error": str(exc)}, 400)
        if path.startswith("/api/games/") and path.endswith("/continue"):
            game_id = path.split("/")[-2]
            try:
                return self.send_json(APP.continue_game(game_id))
            except ValueError as exc:
                return self.send_json({"error": str(exc)}, 400)
        return self.send_json({"error": "Not found"}, 404)


def main():
    server_config = CONFIG.get("server", {})
    host = server_config.get("host", "0.0.0.0")
    port = int(server_config.get("port", 8000))
    httpd = ThreadingHTTPServer((host, port), Handler)
    print(f"Serving gomoku-ai on http://{host}:{port}")
    httpd.serve_forever()


if __name__ == "__main__":
    main()
