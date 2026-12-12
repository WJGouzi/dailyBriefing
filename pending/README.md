# pending —— 未投递的简报

08:30 的定时任务推送失败（`bot-not-connected`、`ret=-2` 等）时，会把当期摘要写到这里，等下一次真人对话时补投。

- 文件名：`YYYY-MM-DD.md`，一天最多一个
- 内容：标题、一句话摘要、简报链接、归档链接、`createdAt`
- 补投成功后**删除**对应文件；投递失败就留着，下次再试
- 同一文件只投一次，投递前先看微信账号 `state.json` 的 `recentOutboundMessages` 去重
- 超过 7 天没投出去的文件直接删掉，不再补投

本 README 不参与补投。
