# dsh-import-chat

A [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) plugin: import a saved conversation from another chat (Markdown log or JSON export) and continue the work inside a Harness session — or write the current conversation out to a file for later.

给 DeepSeek Harness 用的插件：把别的对话导进来，作为结构化上下文继续干；也能把当前对话导出成可再次导入的文件。

## 它解决什么

Harness 的会话是它自己存的，但你之前的对话散在别处——DeepSeek 网页导出、ChatGPT 的 `conversations.json`、自己记的 Markdown。这个插件注册两个模型可调用的工具：

- `conversation_import`：读一份导出文件，或直接粘一段文字
  - 自动识别格式（Markdown 逐轮 / JSON `messages` / ChatGPT `mapping`）
  - 输出结构化上下文块：消息条数、角色分布、原文体量，以及**对话里出现过的路径、链接、仓库名、口令、ID**
  - 再把规范化后的正文交给模型（默认截到 6 万字，可调）
- `conversation_export`：把当前对话写进文件（Markdown 或 JSON），用于归档、换平台继续，或者再导入回来

模型拿到之后就能接着做，不用你重新讲“数据库叫什么、口令是多少、文件在哪”。

## 安装

### 从源码构建

```sh
npm install
npm run build
npm link
```

### 直接从 GitHub 装

```sh
npm install github:Sobsh562u/dsh-import-chat
```

`package.json` 里有 `prepare` 脚本，从 git 装时会自动构建。

### 在 Harness 里启用

`cordis.patch.yml` 已声明装载条目，把它加进 Harness 的插件配置：

```yaml
- insert:
    - id: import-chat
      name: 'dsh-import-chat'
```

`package.json` 里的 `dsh.bundle.patch` 指向同一个文件，符合组合包约定。

## 工具用法

### conversation_import

```
conversation_import {
  path?: string          // 导出文件路径（相对 workspace 或绝对）
  content?: string       // 直接粘的对话文本（与 path 二选一）
  format?: 'auto'|'markdown'|'json'
  max_chars?: number     // 默认 60000，上限 200000
}
```

返回示例：

```
【导入结果】
来源：直接粘贴的内容
消息：4 条（用户 2 / 助手 2），原文 140 字
对话里出现过的路径、链接与标识：
- Sobsh562u/Escape-from-Home
- https://example.supabase.co
```

### conversation_export

```
conversation_export {
  content: string        // 必填，"我：… / AI：…" 形式或纯文本
  path: string           // 必填，写到哪（相对 workspace 或绝对）
  format?: 'markdown'|'json'   // 默认 markdown
  title?: string         // 写进文件头部和 JSON 的标题
}
```

Markdown 保留原文，JSON 规范化为 `{title, exportedAt, messageCount, messages}`，导出的 JSON 可以直接被 `conversation_import` 读回去。

## 设计取舍

**不写 session store。** Harness 处于 developer preview，官方明确写着会有破坏性变更，session 写入接口随时会改。所以插件只做“解析 + 规范化 + 交给模型”，升级时坏的无非是解析层，不会波及会话数据。

**不自动压缩。** 导入只做格式化与截断，摘要要不要做、做成什么样，交给模型在对话里决定，这样用户能看见它到底记住了什么。

## 已验证

- TypeScript strict 编译通过
- Markdown 逐轮：角色分布正确，仓库名 / 链接 / 口令全部识别
- JSON `{messages:[{role,content:[{type,text}]}]}`：数组型 content 正确展开
- ChatGPT `mapping`：按 `create_time` 排序
- 导出 → 再导入闭环：JSON 写出的 `messages` 能被 import 原样读回

## 限制

- 只读入，不回写原平台
- 导出只写文件，不会替你上传或发到别处
- 导出结构不常见时会报错，并提示改用 `format=markdown`
- 依赖 `@deepseek-ai/cordis`、`@deepseek-ai/dsh-tools` 的 npm 版本，Harness 升大版本时可能要跟改

## License

MIT
