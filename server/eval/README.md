# EasyTrip Agent 评测

[第六阶段断点恢复及故障测试](checkpoint.md) · [第五阶段上下文工程与复现实验](context-engineering.md) · [三组实测结果](phase5-results.md)

在 server 目录使用 Node.js 22.19+。每个 cases 文件表示一个请求，文件名关联对应轨迹。

| 命令 | 输入与输出 |
| --- | --- |
| `npm run eval -- --fixture` | 读取 fixtures 中的合成提交序列，生成 latest.md 和 report.json。无需联网。 |
| `npm run eval:check` | 将 report.json 与 baseline.json 对照。CI 先回放再检查，两步都要成功。 |
| `npm run eval:baseline` | 审查本次回放结果后显式更新基线。将基线和样本一起提交。 |
| `npm run eval -- --live` | 使用配置的真实模型和地图服务，生成 live.md 和 live.json。会产生外部请求和费用。 |
| `npm run eval -- --record` | 同时在 recorded/ 保存逐轮原始提交，会覆盖同名轨迹。 |
| `npm run eval -- --replay` | 使用当前校验器复查录制轨迹，输出 replay.md 与 replay.json。不会重新请求模型。 |

默认运行合成回放。设置 EVAL_LIVE=1 也会启用真实模型，显式 --fixture 优先。三个 fixture_only 请求只用于测试失败路径。真实模型使用原有八个请求。历史 report.md 只保留旧版最终结果，旧版单份计划没有逐轮信息，不能用于计算首次通过率。

## 统计规则

- 一次提交指模型发出一次 submit_trip_plan 调用。只调用搜索工具的回合计入 Token 和耗时，不计入提交次数。SDK 拒绝的调用也要记录。
- 首次通过率和最终通过率的分母均为全部任务。未提交和执行异常记为失败。首次通过要求第一次提交被接收且最终校验通过。
- 跨轮修复成功率的分母是首次失败后在后续模型回合再次提交的任务数。分子是其中最终通过的任务数。一次响应内的多次提交只算一个模型回合。
- JSON 的 turns 保存每轮耗时、输入与输出 Token 和工具名称。attempts 通过 turn 引用该回合，记录接收状态、错误码和具体原因。平均 Token 以有回合数据的任务为分母。合成轨迹没有实测用量。
- 回放沿用原始工具接收结果，再按当前规则复验。即使验收规则放宽，被工具拒绝过的计划也不会自动变成成功任务。
- 轨迹按次序比较状态及错误码。重庆四日游首轮缺三天时必须出现 DAY_COUNT 和 DATE_RANGE，第二轮通过。若首轮被错误放行，即使最终通过率未下降，CI 也会失败。

## 添加用例

在 cases 添加请求，在 fixtures 添加同名 JSON，attempts 按顺序保存计划候选，每个候选视作独立一轮。空数组表示没有提交。合成样本中的景点和餐食为占位数据，不能用来评价 POI 真实性。新增规则时先检查每个失败原因，再决定是否更新基线。

对比模型时固定请求集、模型版本和工具数据，分别保存各次报告。真实运行使用在线工具，未固定地图快照时应注明数据变化。录制目录及运行报告默认不纳入 Git。

## 第二阶段

[真实模型与地图核验结果](phase2-results.md)记录了两版指标和费用口径。设置 EVAL_BATCH 可以将录制结果写入 recorded 下的独立子目录，回放时使用相同批次名。EVAL_CONCURRENCY 支持 1、2、3，默认 1。每个真实请求在 240 秒后发送取消信号。回放读取当时的地图证据，不联网更新。报告中的 verification 字段分别统计景点匹配、路段耗时覆盖和含待确认项的任务。

在 PowerShell 中回放已录制的第二阶段结果可运行以下命令。

```powershell
$env:EVAL_BATCH = 'phase2'
npm run eval -- --replay
```


## 第四阶段 · 三组实测

直接打开 [离线演示](phase4-demo.html) 即可查看逐次提交。阅读 [评分报告](phase4-results.md) 和 [面试复盘](phase4-interview.md)。提交到仓库的 [汇总与逐任务指标](phase4-results.json) 只含用例标识、错误码、计数及费用等信息。原始行程、Pi 会话和地图快照位于被忽略的 recorded 目录，不随仓库分发。

有完整原始记录的机器可在 server 目录执行 `npm run eval:report` 离线重算三轮。只有第一轮时用 `npm run eval:report -- --rounds=1`。报告命令检查请求、模型、城市快照指纹及历史路线一致性，会重新生成 phase4-results.json、phase4-results.md 和 phase4-demo.html。其他机器可直接阅读已生成的文件，或另选批次重新采集。

以下 PowerShell 命令会使用配置的高德和官方 deepseek-flash，产生外部请求和费用。原版要求本地 Git 有 4506bf6 对应历史。每批用新名字，三组共享候选集。相同批次已有任务跳过，不要混用不同版本。

```powershell
$env:EVAL_BATCH = 'trial01'
npm run eval:map
npm run eval:experiment -- --paid
npm run eval:repeat -- --paid
npm run eval:report
```

第一轮运行 24 次，后两轮各 24 次。追加前按已完成轮次估算三轮模型费，超过 5 元或上轮有运行异常则停止。预测值不是硬性费用上限。单任务 240 秒，60,000 Token 为回合结束时的中止阈值，原版中止计数不含缓存读取，报表含缓存。价格按 2026-12-16 的 [DeepSeek 高峰价](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/) 估算，后续复测请核对价格。地图按有向路段和方式首次采集，随后只读复用。历史天气无数据，统一标记未知。新批次的候选和模型输出都可能变化。

## 自适应 Agent 路由

运行 `npm run eval:route` 使用仓库中的第四阶段逐任务指标生成[历史回放](route-results.md)，无需密钥。每对请求按实际执行时相同的路由函数选取一条记录。修改用例内容时应重新采集对应的对照记录，避免请求和同名旧分数混用。

[新请求对照](route-live-results.md)使用四组新增请求及固定预算，比较强制多 Agent 和自动模式。原始批次名为 route-holdout，本地保存过该批次的机器只需设置 `$env:EVAL_BATCH='route-holdout'` 后运行 `npm run eval:route:report` 即可离线复核。

新建批次的 PowerShell 示例会调用高德和付费模型。原实验复制了 phase4-r3 批次的 map.json 后补查新路线。若没有历史快照，下列命令可以独立生成新候选，结果可能不同。

```powershell
$env:EVAL_BATCH='route-trial01'
npm run eval:map -- --holdout
npm run eval:experiment -- --paid --holdout
npm run eval:route:report
Remove-Item Env:EVAL_BATCH
```

路由只在服务端读取 `TRIP_AGENT_MODE`。使用 `auto` 时单日恢复按重试请求重新判断，不会重复研究整个行程。活动流中的 `agent_route` 记录选择结果，常规规划任务的 `agent.route` span 包含模式、原因码、城市数、天数和研究配额。低配额触发依据是 Token 数，不是行程预算金额。

## 第七阶段　独立城市留出、重复运行与偏好评审

[请求定义](suite.ts)将原 8 种规划请求和新增 16 种请求组成开发集，另设 8 种未见城市请求作为留出集。原有合成失败用例仍用于 CI，不计入这 32 种请求。开发集可用于调整模型和规则，留出集用于检查泛化。读过本轮结果后如继续调参，应另外准备新的留出请求。

### 本轮观测

[留出集报告](phase7-test.md)和[逐次记录](phase7-test.json)覆盖 8 个新城市，每个请求跑两次。本轮仅对留出集执行了真实模型调用。厦门、泉州三日游在两次运行之间由部分路线待确认变为全证据通过。硬约束通过不代表路线时间全部有据可查。

16 份行程中有 14 份取得有效偏好评分，另两份评审未通过格式或引用检查。回查本地原始日程，昆明第一轮列出斗南七彩花海，南京与扬州第二轮中扬州当天列出个园和何园。两份均保留缺失状态，未用复核结论补分。未验证实际花期、营业时间或交通可达性。

### 评分口径

- [规则评分](assessment.ts)清除原有核验标签，在统一的只读地图快照上复核。首次通过取自 Pi 原始会话首次提交参数。两轮都通过、两轮证据均齐全、证据判定变化均以请求对为分母。
- [工具审计](quality.ts)按调用 ID 对应响应，核对工具名、城市与错误标志。相同参数按键排序后查重。该指标不检查景点搜索是否相关，也不把同参数重复等同于无效。研究会话未保存逐条参数，不计入该指标。
- [偏好评审](judge.ts)只向模型提供当前样例的目标、城市、景点、餐饮及日程摘要。0 分表示未体现或冲突，1 分表示部分满足，2 分表示明确满足。正分必须附上能在日程字段中逐字找到的引文。0 分、缺失和未交付分开处理。分数不影响规则校验或应用交付。
- [校准用例](calibration.ts)预先设定两个目标，每个目标分别构造无关、部分和完全满足的行程。模型不接收期望分。校准结果与正式样例分开报告。生成器与评审器使用同一模型，存在自评偏差。

### 运行方法

在 server 目录执行 `npm test -- test/unit/quality.test.ts` 检查请求合法性、城市隔离、工具审计和评分边界。原机器上设置 `$env:EVAL_BATCH='phase7-test'` 后执行 `npm run eval:quality -- --suite=test` 可离线重算。原始会话与地图文件不随仓库发布。该命令会覆盖对应套件的报告文件。

下面的 PowerShell 示例使用独立批次，前五步会访问地图或付费模型。使用 dev 时将所有 test 参数改为 dev 并更换批次名。每个开发集批次会产生 48 次规划，留出集为 16 次，另计评审。显式 --paid 不可省略。

```powershell
$env:EVAL_BATCH='new-test-batch'
npm run eval:map -- --suite=test
$env:EVAL_ROUND='1'
npm run eval:experiment -- --suite=test --paid
$env:EVAL_ROUND='2'
npm run eval:experiment -- --suite=test --paid
npm run eval:judge -- --suite=test --paid
npm run eval:judge -- --suite=test --controls --paid
npm run eval:quality -- --suite=test
Remove-Item Env:EVAL_BATCH,Env:EVAL_ROUND
```

评审结果按输入、模型与评分规则指纹缓存。格式或证据不合格时保存空评分、返回非零退出码，重跑跳过已缓存结果以避免重复扣费。网络异常未保存结果时可以重试。即使存在未评分记录，也应继续离线出报告，核对有效覆盖率。不要为了提高分数反复评审同一份结果。
