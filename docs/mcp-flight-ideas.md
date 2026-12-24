# 行程内机票比价

使用 `https://therewego.world/mcp` 和浏览器 OAuth。先调用 `account_get`，确认区域、授权范围和当前身份。再用 `trip_get` 获取 `variants[].id`。Global 兼容原 UUID，CN 使用 `cn:` 前缀，同一请求不能混用。读取需要 `trips:read`，写入同时需要 `trips:write` 和 `trips:read`（会返回原记录）。授权仅对当前仍可编辑的行程有效。现有成员为 owner、collaborator，只读 OAuth 不能写，公开分享查看者没有成员权限。

这组工具读写网页「Ideas → Flights」的 `research_items`。独立个人收藏使用 `idea_*`，正式 Plan 使用行程编辑器。候选写入不会执行 Apply，也不跟随更新已经应用到 Plan 的快照。

| 工具                             | 除 trip_id 和 variant_id 外的输入                                              |
| -------------------------------- | ------------------------------------------------------------------------------ |
| `trip_flight_idea_list`          | 可选 `idea_ids`、`include_archived`、`cursor`、`limit`，每页最多 50 条完整记录 |
| `trip_flight_idea_get`           | `idea_id`，也能读取归档项                                                      |
| `trip_flight_idea_create`        | `fields`，至少填写 title、source_url 或 note 中的一项                          |
| `trip_flight_idea_update`        | `idea_id`、`expected_revision`、`patch`，只传变化的字段                        |
| `trip_flight_idea_archive`       | `idea_id`、`expected_revision`，恢复使用 update 显式传 `archived:false`        |
| `trip_flight_idea_apply_changes` | `dry_run`、1–50 个 `changes`，各项使用 create、update 或 archive 的字段        |

写入和预演都要提供 8–128 字符的 `idempotency_key`，仅同一请求重试时复用。读取在同一授权中随时可重复。单项写入返回 `idea_id`、`status`、`before`、`after`，批量按输入顺序放在 `results` 中。预演调用实际保存过程后回滚，只留下幂等收据。新建的预演 ID 不能用于提交。检查预演后换一个 key，以相同变更和原始 revision 提交。每条独立执行，同一 ID 不得出现两次。输入结构不合法会拒绝整批。

## 每日查价

以下为占位符，替换为本次读取的标识和版本。一次取回某个方案的候选可以调用 `trip_flight_idea_list`。

```json
{ "trip_id": "<trip>", "variant_id": "<variant>", "include_archived": true }
```

先跳过 `archived:true`。历史网页候选的 `scope` 为 `trip`，在只有一个方案时支持原位修改。多个方案共享历史记录时写入返回 `SHARED_FLIGHT_IDEA`，避免隐式影响其他方案。新增的方案候选仅在对应方案中出现。删除方案时其专属候选转为归档。

外部查价时按航段顺序比较当地日期、机场、营销及实际承运航班。比对时可以把 NH073 和 NH73 视作同一号码，保留原文。再核对旅客构成、舱等、行李和票价产品，多个匹配时停止并请用户确认。写入只按稳定 ID 定位。示例为独立测试数据，使用 `trip_flight_idea_apply_changes`。

```json
{
  "trip_id": "<trip>",
  "variant_id": "<variant>",
  "dry_run": true,
  "idempotency_key": "fare-review-0001",
  "changes": [
    {
      "op": "update",
      "idea_id": "<idea>",
      "expected_revision": "4",
      "patch": {
        "total_price_amount": 820,
        "currency": "USD",
        "flight_details": { "availability": "available", "checked_at": "2026-12-24T06:00:00Z" },
        "segment_patches": [{ "index": 0, "fields": { "departureTime": "09:15" } }]
      }
    }
  ]
}
```

提交后按 `idea_ids` 回读确认。分别汇报 created、updated、archived、restored、unchanged、failed、conflict。单条版本冲突返回 `REVISION_CONFLICT`。冲突应先读取当前条目和手动编辑，再决定是否重做。网页刷新、重连或前台定期同步会取回新版本。打开的旧编辑器和离线队列保留原版本，冲突时保留本地输入。

## 字段

- `total_price_amount` 是所有乘客、所有航段合计，币种为三位大写代码。清空价格同时清空币种。旅客使用 `adult_count`、`child_count`、`flight_details.infant_count`。
- `journey_type` 为 one_way、round_trip 或 multi_city。按实际存储顺序读取 `segments`，用 `journeyIndex` 区分去回程及中转组合。机场当地时间使用 YYYY-MM-DD 和 HH:mm。跨日、跨日期变更线时分别给出出发和到达的本地日期。
- 航段使用网页的 origin、destination、departureDate、departureTime、arrivalDate、arrivalTime、carrier、serviceNumber、originPlace、destinationPlace。可补充 operatingCarrier、operatingNumber、codeshares、departureTerminal、arrivalTerminal、departureTimezone、arrivalTimezone、cabin。局部编辑使用从 0 开始的 `segment_patches`，整个 `segments` 或 `links` 数组只在明确替换或重排时发送。
- `flight_details` 按键合并，支持 cabin、fare_product、carry_on、checked_baggage、changes、refunds、availability、checked_at。来源使用 `source_url` 和 `links:[{label,url}]`，备注使用 `note`。可引用同行程已有的 origin_place_id、destination_place_id、location_place_id。附件只读返回已就绪的文件元数据，原始文件、临时上传和分享授权继续由网页附件流程管理。
