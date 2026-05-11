# gomoku-ai

AI vs AI 五子棋模型能力对比系统。

## 功能

- 服务启动后自动读取 `config/default.json` 中的模型列表。
- 每两个模型之间自动比赛 10 局。
- 同时最多 64 个对局运行。
- Dashboard 展示模型得分列表和比分矩阵。
- 点击比分矩阵单元格可查看两模型之间 10 局状态。
- 单局详情页展示 15x15 棋盘，每颗棋子显示步数。
- 单局详情页右侧展示每一步坐标和耗时。
- 排行榜按得分排序：胜 3 分，平 2 分，输方自己落子达到 10 步得 1 分，少于 10 步得 0 分。
- 模型调用连续 5 次失败后，该局才记录为失败，单次请求超时为 180 秒。
- 失败局不计分，详情页提供“重新对局”按钮。

## 配置

默认配置文件：`config/default.json`。

可以通过环境变量指定配置文件：

```bash
GOMOKU_CONFIG=/path/to/config.json python3 server.py
```

模型配置示例：

```json
{
  "llm": {
    "openaiReasoningEffort": "high",
    "anthropicCompatMaxTokens": 32768,
    "anthropicCompatThinkingBudgetTokens": 16384,
    "providers": [
      {
        "type": "openai",
        "baseurl": "xxx",
        "key": "xxx",
        "models": ["gpt-5.5", "gpt-5.4"]
      },
      {
        "type": "anthropic",
        "baseurl": "xxx",
        "key": "xxx",
        "models": ["glm-5.1", "glm-4.7"]
      }
    ]
  }
}
```

## 启动

```bash
python3 server.py
```

默认访问地址：`http://localhost:8000`。

服务启动时不会逐个连接检查模型。实际对局调用模型失败时，系统会在对应棋局中记录失败结果。系统不会使用假数据或 fallback 模拟模型落子。
