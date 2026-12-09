# ③ RocketMQ 日常操作速查

> **日常操作的核心是"快查、稳改、留痕"。** 本文汇总高频 `mqadmin` 命令、标准操作 SOP、变更台账与账号权限清单，值班时随查随用。🛠️
>
> 系列总览：[RocketMQ 运维体系](/rocketmq-overview)

---

## 1. ⌨️ 常用命令速查

### 通用格式

```bash
# mqadmin 基本用法
sh mqadmin <command> -n <namesrvAddr> [参数]

# 查看所有命令
sh mqadmin help
```

> `-n` 后跟 NameServer 地址，多个用分号分隔：`192.168.1.1:9876;192.168.1.2:9876`

### Topic 管理

```bash
# 创建 Topic（broker-a 上创建，队列数 8）
sh mqadmin updateTopic -n localhost:9876 -b broker-a -t TopicTest -r 8 -w 8

# 查看 Topic 列表
sh mqadmin topicList -n localhost:9876

# 查看 Topic 详情（路由、队列分布）
sh mqadmin topicStatus -n localhost:9876 -t TopicTest

# 删除 Topic
sh mqadmin deleteTopic -n localhost:9876 -c RocketMQ-Cluster -t TopicTest
```

### 消费组管理

```bash
# 创建/更新消费组
sh mqadmin updateSubGroup -n localhost:9876 -b broker-a -g ConsumerGroupTest

# 查看消费组列表
sh mqadmin consumerList -n localhost:9876

# 查看消费组进度（各队列消费位点、堆积量）
sh mqadmin consumerProgress -n localhost:9876 -g ConsumerGroupTest
```

### 消息查询与轨迹

```bash
# 按 MessageId 查询消息
sh mqadmin queryMsgById -n localhost:9876 -i <messageId>

# 按 Key 查询消息
sh mqadmin queryMsgByKey -n localhost:9876 -t TopicTest -k <messageKey>

# 按时间范围查询消息
sh mqadmin queryMsgByUniqueKey -n localhost:9876 -t TopicTest -i <uniqueKey>
```

### 消费位点管理

```bash
# 查看消费位点
sh mqadmin getConsumerStatus -n localhost:9876 -g ConsumerGroupTest -t TopicTest

# 重置消费位点（到指定时间，需先停止消费）
sh mqadmin resetOffsetByTime -n localhost:9876 -g ConsumerGroupTest -t TopicTest -s 2026-12-02 10:00:00
```

### 集群状态

```bash
# 查看集群列表（Broker / 主从角色）
sh mqadmin clusterList -n localhost:9876

# 查看 Broker 运行时状态
sh mqadmin brokerStatus -n localhost:9876 -b 192.168.1.10:10911
```

---

## 2. 📋 标准操作 SOP

### 2.1 创建 Topic

1. 确认接入申请已通过评审（见[业务对接规范](/rocketmq-business)）
2. 选择 Broker 节点，规划读写队列数
3. 执行 `updateTopic`
4. 用 `topicStatus` 验证队列分布
5. 更新 Topic 台账

### 2.2 重置消费位点（高危）

> ⚠️ **必须先停消费**，否则位点会被覆盖。操作前记录当前位点和时间。

1. 通知业务方暂停消费者
2. 用 `consumerProgress` 记录当前位点
3. 执行 `resetOffsetByTime`
4. 确认位点已变更
5. 恢复消费，观察堆积是否回落
6. 在变更台账中记录原因与操作人

### 2.3 死信消息处理

1. 用 `consumerProgress` 确认死信数量
2. 查询 `%DLQ%<消费组>` 中的消息内容
3. 判断原因：消息格式错误 / 消费逻辑 Bug / 下游故障
4. 修复后重新投递（ republish ）或补偿业务数据
5. 记录到故障/问题台账

---

## 3. 📒 变更记录台账模板

所有对集群的变更（创建 Topic、重置位点、参数调整、扩缩容）都必须留痕：

```markdown
| 时间 | 操作人 | 变更类型 | 对象 | 变更内容 | 影响范围 | 审批人 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 2026-12-02 10:00 | 张三 | 创建Topic | order_pay_prod | 队列数 8 | 新增，无影响 | 李四 |
| 2026-12-02 15:30 | 张三 | 重置位点 | order_payservice | 回退到 09:00 | 该消费组重复消费 | 李四 |
```

> 💡 台账建议用 Git 管理的 Markdown 文件，或录入 CMDB，保证可追溯、可审计。

---

## 4. 🔐 账号与权限清单

RocketMQ 5.x 支持 ACL 权限控制，生产环境应启用：

| 账号 | 角色 | 权限 | 用途 |
| :--- | :--- | :--- | :--- |
| admin | 管理员 | 全部 Topic 读写 + 管理 | 运维操作 |
| producer_x | 生产者 | 指定 Topic 写 | 业务生产 |
| consumer_x | 消费者 | 指定 Topic/消费组 读 | 业务消费 |

**权限管理要点**：
- 遵循最小权限原则，业务账号只授权必要 Topic
- Topic / 消费组变更权限收归运维
- 定期审计账号，清理离职人员与废弃业务账号
- ACL 配置文件：`conf/plain_acl.yml`，修改后需重启 Broker 生效

---

## 5. ⚠️ 操作风险提示

1. **`deleteTopic` 不可逆**：删除前确认无生产/消费，做好数据备份。
2. **重置位点会重复消费**：业务端必须幂等，否则造成数据重复。
3. **变更避开业务高峰**：参数调整、重启等操作在低峰期执行。
4. **dev / prod 隔离**：测试命令不要直接在生产执行，`-n` 地址反复确认。
5. **保留操作回退方案**：任何变更都要想好"出问题怎么退回"。
