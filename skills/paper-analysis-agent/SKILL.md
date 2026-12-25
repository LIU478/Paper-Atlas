---
name: paper-analysis-agent
description: 自动读取新加入的 PDF，提取论文全文并生成可追溯的中文结构化分析。适用于论文阅读器的导入、重新分析和批量分析。
---

# Paper Analysis Agent

## 目标

每当项目文件夹出现新的 `.pdf`，为该论文生成并保存以下字段：

- `title` 与 `title_zh`
- `problem` 主要解决问题
- `model` 使用的模型与输入输出
- `training` 数据、训练流程、损失、评估
- `innovation` 论文创新点
- `keywords` 任务关键词
- `evidence` 支撑结论的原文片段和页码
- `limitations` 局限、假设和复现风险

## 工作流

1. 用 `pdftotext -layout` 提取文本，保留页码分隔符。
2. 先读取摘要、方法、训练、实验、结论。全文过长时按章节分块。
3. 使用 Agent API 的 Structured Outputs 返回固定 JSON Schema。
4. 对每个结论保留 `evidence`，不能把推断写成论文事实。
5. 写入 SQLite 的 `analysis` 表，并刷新右侧面板。
6. 若 API 不可用，使用本地规则提取，状态标记为 `heuristic-draft`，不能伪装成完成分析。

## 分析规则

- 论文原文事实标记为 `paper`。
- 代码或配置事实标记为 `code`。
- 根据论文推导的建议标记为 `inference`。
- 找不到信息时返回“论文未说明”，不要编造超参数。
- 中文总结要面向 RL、机器人学习和 VLA 初学者，首次出现的术语要给出中文解释。

## 输出契约

```json
{
  "title": "string",
  "title_zh": "string",
  "problem": "string",
  "model": "string",
  "training": "string",
  "innovation": "string",
  "keywords": ["string"],
  "evidence": [{"section":"string","page":"string","quote":"string","claim_type":"paper|code|inference"}],
  "limitations": ["string"],
  "status": "agent|heuristic-draft|error"
}
```
