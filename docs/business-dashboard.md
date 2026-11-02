# 经营看板

后台数据看板新增 `Business` 分区（管理员可见），用于回答「这段时间收了多少钱、
消耗了多少、谁在付费、新用户有没有转化」。数据全部来自现有表，没有新增埋点。

## 入口

- 页面：`/dashboard/business`，也可从数据看板的 `Business` 标签进入。
- 接口：`GET /api/data/business`，`AdminAuth`，访问令牌需要 `log:read`。

查询参数：

| 参数 | 说明 |
|---|---|
| `start_timestamp` / `end_timestamp` | Unix 秒，必填，区间最长 366 天 |
| `tz_offset` | 管理员时区偏移，单位分钟，东八区为 `480`；决定「按天」的分桶边界 |

## 指标口径

| 指标 | 来源 | 口径 |
|---|---|---|
| 充值收入 | `top_ups.money` | 仅 `status=success`，按 `complete_time` 落在区间内 |
| 充值笔数 / 客单价 | `top_ups` | 成功订单数；收入 ÷ 笔数 |
| 充值额度 | `top_ups.amount` | 成功充值实际入账的 quota |
| 消耗金额 | `quota_data.quota` | 区间内所有小时桶求和，按当前展示汇率换算 |
| 请求数 | `quota_data.count` | 与消耗同源 |
| 新增用户 | `users.created_at` | 区间内注册（不含已软删除） |
| 付费用户 | `top_ups` 去重 | 区间内成功充值的去重用户 |
| 活跃用户 | `quota_data` 去重 | 区间内有消耗的去重用户 |
| 新用户付费/调用 | `top_ups` / `quota_data` join `users` | 注册时间也在区间内的用户 |
| 用户余额 | `users.quota` | 当前所有活跃用户未消耗余额（当前值，不是区间值） |

每日趋势按 `tz_offset` 换算本地日历日后分桶；收入与消耗值都使用后台配置的
展示币种，因此可以直接放在同一张图上。

## 已知限制

- 消耗依赖 `DataExportEnabled`（默认开启）写入 `quota_data`。关闭后数据看板与
  经营看板都会缺少消耗数据。
- 充值收入只统计钱包充值；订阅订单在 `subscription_orders`，目前不计入。
- 上游成本没有逐请求记录，页面只展示收入与消耗，不计算毛利。
- `quota_data` 按小时落库，最近一小时的数据可能有延迟。
