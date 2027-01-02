import { defineConfig } from 'vitepress'

// 侧边栏配置
const sidebar = [
  {
    text: '网络',
    collapsed: true,
    items: [
      {
        text: '交换技术',
        collapsed: true,
        items: [
          { text: '交换技术总览', link: '/network-switching' },
          { text: 'VLAN 虚拟局域网', link: '/network-vlan' },
          { text: 'Trunk 与 Hybrid 链路', link: '/network-trunk-hybrid' },
          { text: 'QinQ 双层标签', link: '/network-qinq' }
        ]
      },
      {
        text: '路由技术',
        collapsed: true,
        items: [
          { text: '路由技术总览', link: '/network-routing' },
          { text: 'RIP 路由协议', link: '/network-rip' },
          { text: 'IS-IS 路由协议', link: '/network-isis' },
          { text: 'OSPF 路由协议', link: '/network-ospf' },
          { text: 'BGP 路由协议', link: '/network-bgp' }
        ]
      },
      {
        text: '数据中心 Overlay',
        collapsed: true,
        items: [
          { text: '数据中心 Overlay 总览', link: '/network-datacenter-overview' },
          { text: 'VXLAN 大二层 Overlay', link: '/network-vxlan' },
          { text: 'BGP EVPN 控制平面', link: '/network-bgp-evpn' }
        ]
      },
      {
        text: 'M-LAG 与高可靠',
        collapsed: true,
        items: [
          { text: 'M-LAG链路聚合', link: '/M-LAG' },
          { text: 'M-LAG 日常操作速查', link: '/mlag-daily-ops' },
          { text: 'M-LAG 监控告警建设', link: '/mlag-alerting' },
          { text: 'M-LAG 故障处理手册', link: '/mlag-troubleshooting' },
          { text: 'M-LAG 性能调优指南', link: '/mlag-tuning' },
          { text: 'M-LAG 巡检工作清单', link: '/mlag-inspection' }
        ]
      }
    ]
  },
  {
    text: 'Docker',
    collapsed: true,
    items: [
      { text: 'Docker 运维命令', link: '/docker-ops' },
      { text: 'Docker 镜像加速', link: '/docker-mirror' },
      { text: 'Docker 故障处理手册', link: '/docker-troubleshooting' },
      { text: 'Docker 监控告警建设', link: '/docker-alerting' },
      { text: 'Docker 性能调优指南', link: '/docker-tuning' },
      { text: 'Docker 巡检工作清单', link: '/docker-inspection' },
      { text: 'Docker Compose 基础入门与核心概念', link: '/docker-compose-basics' },
      { text: 'Docker Compose compose.yaml 语法与指令参考', link: '/docker-compose-syntax' },
      { text: 'Docker Compose 多服务编排实战', link: '/docker-compose-multi-service' },
      { text: 'Docker Compose 环境变量、.env 与多文件覆盖', link: '/docker-compose-env-overrides' },
      { text: 'Docker Compose 生产部署、systemd 托管与资源治理', link: '/docker-compose-production' },
      { text: 'Docker Compose 常见故障排查', link: '/docker-compose-troubleshooting' },
      { text: 'Docker Compose 性能与资源调优', link: '/docker-compose-tuning' },
      { text: 'Docker Compose 巡检工作清单', link: '/docker-compose-inspection' }
    ]
  },
  {
    text: 'Linux',
    collapsed: true,
    items: [
      {
        text: 'Linux 运维实战',
        collapsed: true,
        items: [
          { text: '① 常用命令速查与文本三剑客', link: '/linux-command-quickref' },
          { text: '② Shell 编程从入门到实战', link: '/shell-programming' },
          { text: '③ 系统初始化与基础配置', link: '/linux-init-setup' },
          { text: '④ 磁盘管理与文件系统修复', link: '/linux-storage-fs' },
          { text: '⑤ 网络管理与防火墙配置', link: '/linux-network-firewall' },
          { text: '⑥ 服务部署与运维工具', link: '/linux-service-deploy' },
          { text: '⑦ 软件包管理与 RPM 制作', link: '/linux-package-rpm' },
          { text: '⑧ 系统启动、内核与故障恢复', link: '/linux-boot-kernel' },
          { text: '⑨ 性能调优、压测与巡检', link: '/linux-tuning-monitor' },
          { text: '⑩ openEuler 与硬件管理', link: '/linux-openeuler-hardware' },
          { text: '附：误删 /usr 目录恢复', link: '/linux-recovery' },
          { text: '专题：systemd 深入与启动排障', link: '/linux-systemd' },
          { text: '专题：cgroup v2 统一层级与资源控制', link: '/linux-cgroup-v2' },
          { text: '专题：eBPF 可观测性诊断', link: '/linux-ebpf' }
        ]
      }
    ]
  },
  {
    text: 'DevOps 自动化',
    collapsed: true,
    items: [
      { text: 'Ansible 运维速查与 Playbook 实战', link: '/ansible-ops' }
    ]
  },
  {
    text: '云计算',
    collapsed: true,
    items: [
      {
        text: 'Kubernetes',
        collapsed: true,
        items: [
          { text: '① 总体架构与集群部署', link: '/kubectl-command' },
          { text: '② 节点与容器运行时架构', link: '/k8s-inspection' },
          { text: '③ 工作负载与调度架构', link: '/k8s-business' },
          { text: '④ 存储架构', link: '/k8s-storage' },
          { text: '⑤ 网络架构', link: '/k8s-troubleshooting' },
          { text: '⑥ 编排与自动化架构', link: '/k8s-tuning' },
          { text: '⑦ 可观测性与告警架构', link: '/k8s-alerting' }
        ]
      },
      {
        text: 'OpenStack',
        collapsed: true,
        items: [
          { text: '① 总体架构与部署', link: '/openstack-cluster' },
          { text: '② 计算虚拟化架构', link: '/openstack-business' },
          { text: '③ 存储架构', link: '/openstack-daily-ops' },
          { text: '④ 网络架构', link: '/openstack-alerting' },
          { text: '⑤ 编排与调度架构', link: '/openstack-troubleshooting' },
          { text: '⑥ 可观测性与告警架构', link: '/openstack-tuning' },
          { text: '⑦ 高可靠与故障域设计', link: '/openstack-inspection' },
          { text: '专项：NoValidHost 与 Placement 库存不一致', link: '/openstack-fault-novalidhost' },
          { text: '专项：Overlay MTU 黑洞（大包不通）', link: '/openstack-fault-mtu-blackhole' },
          { text: '专项：RabbitMQ 分区与 Galera 仲裁丢失', link: '/openstack-fault-rabbitmq-galera' }
        ]
      },
      {
        text: 'OpenShift',
        collapsed: true,
        items: [
          { text: '① 总体架构与集群部署', link: '/openshift-cluster' },
          { text: '② 节点与容器运行时架构', link: '/openshift-business' },
          { text: '③ 计算虚拟化架构', link: '/openshift-daily-ops' },
          { text: '④ 存储架构', link: '/openshift-alerting' },
          { text: '⑤ 网络架构', link: '/openshift-troubleshooting' },
          { text: '⑥ 编排与自动化架构', link: '/openshift-tuning' },
          { text: '⑦ 可观测性与告警架构', link: '/openshift-inspection' },
          { text: '专项：etcd 仲裁丢失与状态恢复', link: '/openshift-fault-etcd-quorum' },
          { text: '专项：控制面证书过期与 CSR 积压', link: '/openshift-fault-expired-certs' },
          { text: '专项：MCP 卡 UPDATING 与 drain 阻塞', link: '/openshift-fault-mcp-drain' },
          { text: '专项：SCC 拒绝任意 UID', link: '/openshift-fault-scc-uid' },
          { text: '专项：坏 Route 拖垮 Router', link: '/openshift-fault-router-reload' },
          { text: '专项：Geneve 大包不通（6081/MTU）', link: '/openshift-fault-ovn-geneve-mtu' },
          { text: '专项：默认 Ingress 证书过期与分片失配', link: '/openshift-fault-ingress-cert-sharding' },
          { text: '专项：EgressIP 网关故障转移失败', link: '/openshift-fault-egressip-gateway-ha' },
          { text: '专项：PVC 挂载失败与 RWO Multi-Attach', link: '/openshift-fault-pvc-mount' },
          { text: '专项：外部流量策略与源 IP 丢失', link: '/openshift-fault-external-traffic-policy' },
          { text: '专项：虚拟化实时迁移失败与 virt-launcher 卡住', link: '/openshift-fault-virtualization-live-migration' }
        ]
      }
    ]
  },
  {
    text: '中间件',
    collapsed: true,
    items: [
      {
        text: 'RocketMQ',
        collapsed: true,
        items: [
          { text: 'RocketMQ运维总览', link: '/rocketmq-overview' },
          { text: '① 集群部署3A3S', link: '/rocketmq-cluster' },
          { text: '② 业务对接规范', link: '/rocketmq-business' },
          { text: '③ 日常操作速查', link: '/rocketmq-daily-ops' },
          { text: '④ 监控告警建设', link: '/rocketmq-alerting' },
          { text: '⑤ 故障处理手册', link: '/rocketmq-troubleshooting' },
          { text: '⑥ 性能调优指南', link: '/rocketmq-tuning' },
          { text: '⑦ 巡检工作清单', link: '/rocketmq-inspection' }
        ]
      },
      {
        text: 'TongWeb',
        collapsed: true,
        items: [
          { text: '① 集群部署实战', link: '/tongweb-cluster' },
          { text: '② 业务对接规范', link: '/tongweb-business' },
          { text: '③ 日常操作速查', link: '/tongweb-daily-ops' },
          { text: '④ 监控告警建设', link: '/tongweb-alerting' },
          { text: '⑤ 故障处理手册', link: '/tongweb-troubleshooting' },
          { text: '⑥ 性能调优指南', link: '/tongweb-tuning' },
          { text: '⑦ 巡检工作清单', link: '/tongweb-inspection' }
        ]
      },
      {
        text: 'TongLink/Q',
        collapsed: true,
        items: [
          { text: '① 集群部署实战', link: '/tonglinkq-cluster' },
          { text: '② 业务对接规范', link: '/tonglinkq-business' },
          { text: '③ 日常操作速查', link: '/tonglinkq-daily-ops' },
          { text: '④ 监控告警建设', link: '/tonglinkq-alerting' },
          { text: '⑤ 故障处理手册', link: '/tonglinkq-troubleshooting' },
          { text: '⑥ 性能调优指南', link: '/tonglinkq-tuning' },
          { text: '⑦ 巡检工作清单', link: '/tonglinkq-inspection' },
          { text: '专题：Q-D / Q-CN 分布式版部署与高可用', link: '/tonglinkq-distributed-deployment' }
        ]
      },
      {
        text: 'Kafka',
        collapsed: true,
        items: [
          { text: '① KRaft 集群部署', link: '/kafka-cluster' },
          { text: '② 业务对接规范', link: '/kafka-business' },
          { text: '③ 日常操作速查', link: '/kafka-daily-ops' },
          { text: '④ 监控告警建设', link: '/kafka-alerting' },
          { text: '⑤ 故障处理手册', link: '/kafka-troubleshooting' },
          { text: '⑥ 性能调优指南', link: '/kafka-tuning' },
          { text: '⑦ 巡检工作清单', link: '/kafka-inspection' },
          { text: '专题：Kafka Streams 与 exactly-once 语义', link: '/kafka-streams-exactly-once' },
          { text: '专项：ISR 收缩与磁盘写满连锁故障', link: '/kafka-fault-isr-disk' }
        ]
      },
      {
        text: 'Elasticsearch',
        collapsed: true,
        items: [
          { text: '① 集群部署', link: '/elasticsearch-cluster' },
          { text: '② 业务对接', link: '/elasticsearch-business' },
          { text: '③ 日常操作', link: '/elasticsearch-daily-ops' },
          { text: '④ 监控告警', link: '/elasticsearch-alerting' },
          { text: '⑤ 故障处理', link: '/elasticsearch-troubleshooting' },
          { text: '⑥ 性能调优', link: '/elasticsearch-tuning' },
          { text: '⑦ 巡检预防', link: '/elasticsearch-inspection' }
        ]
      },
      {
        text: 'IBM MQ 9.3',
        collapsed: true,
        items: [
          { text: '① 理论概念与核心架构', link: '/ibmmq-concepts' },
          { text: '② 安装部署实战', link: '/ibmmq-deployment' },
          { text: '③ 业务对接规范', link: '/ibmmq-business' },
          { text: '④ 运维操作速查', link: '/ibmmq-operations' },
          { text: '⑤ 故障排查手册', link: '/ibmmq-troubleshooting' },
          { text: '⑥ 巡检工作清单', link: '/ibmmq-inspection' }
        ]
      }
    ]
  },
  {
    text: '数据库',
    collapsed: true,
    items: [
      {
        text: 'MySQL',
        collapsed: true,
        items: [
          { text: '① 主从部署与高可用', link: '/mysql-cluster' },
          { text: '② 业务对接规范', link: '/mysql-business' },
          { text: '③ 日常操作速查', link: '/mysql-daily-ops' },
          { text: '④ 监控告警建设', link: '/mysql-alerting' },
          { text: '⑤ 故障处理手册', link: '/mysql-troubleshooting' },
          { text: '⑥ 性能调优指南', link: '/mysql-tuning' },
          { text: '⑦ 巡检工作清单', link: '/mysql-inspection' },
          { text: '专项：MDL 元数据锁连锁阻塞', link: '/mysql-fault-mdl-lock' },
          { text: '专项：隐式转换致索引失效', link: '/mysql-fault-implicit-cast' },
          { text: '专项：主从静默漂移', link: '/mysql-fault-replica-drift' },
          { text: '专项：连接数打满与管理端口', link: '/mysql-fault-conn-exhausted' },
          { text: '专项：RR 间隙锁与死锁', link: '/mysql-fault-gap-lock-deadlock' },
          { text: '专题：InnoDB Cluster 与 MySQL Router 高可用', link: '/mysql-innodb-cluster' },
          { text: '专题：MySQL 分区表设计与运维实战', link: '/mysql-partitioning' }
        ]
      },
      {
        text: 'PostgreSQL',
        collapsed: true,
        items: [
          { text: '① 集群部署与高可用选型', link: '/postgresql-cluster' },
          { text: '② 业务对接规范', link: '/postgresql-business' },
          { text: '③ 日常操作速查', link: '/postgresql-daily-ops' },
          { text: '④ 监控告警建设', link: '/postgresql-alerting' },
          { text: '⑤ 故障处理手册', link: '/postgresql-troubleshooting' },
          { text: '⑥ 性能调优指南', link: '/postgresql-tuning' },
          { text: '⑦ 巡检工作清单', link: '/postgresql-inspection' }
        ]
      },
      {
        text: 'MongoDB',
        collapsed: true,
        items: [
          { text: '① 集群部署与高可用选型', link: '/mongodb-cluster' },
          { text: '② 业务对接规范', link: '/mongodb-business' },
          { text: '③ 日常操作速查', link: '/mongodb-daily-ops' },
          { text: '④ 监控告警建设', link: '/mongodb-alerting' },
          { text: '⑤ 故障处理手册', link: '/mongodb-troubleshooting' },
          { text: '⑥ 性能调优指南', link: '/mongodb-tuning' },
          { text: '⑦ 巡检工作清单', link: '/mongodb-inspection' }
        ]
      },
      {
        text: 'Redis',
        collapsed: true,
        items: [
          { text: '① 高可用部署选型', link: '/redis-cluster' },
          { text: '② 业务对接规范', link: '/redis-business' },
          { text: '③ 日常操作速查', link: '/redis-daily-ops' },
          { text: '④ 监控告警建设', link: '/redis-alerting' },
          { text: '⑤ 故障处理手册', link: '/redis-troubleshooting' },
          { text: '⑥ 性能调优指南', link: '/redis-tuning' },
          { text: '⑦ 巡检工作清单', link: '/redis-inspection' },
          { text: '专项：fork/COW 与 OOM', link: '/redis-fault-fork-cow' },
          { text: '专项：大 Key 阻塞', link: '/redis-fault-bigkey-block' },
          { text: '专项：Sentinel 脑裂丢数据', link: '/redis-fault-splitbrain' },
          { text: '专项：复制积压与全量同步风暴', link: '/redis-fault-repl-backlog' },
          { text: '专项：热 Key 打爆单分片', link: '/redis-fault-hotkey-lfu' },
          { text: '专题：Redis Stack 演进与 Redis 8 内置模块实战', link: '/redis-stack-modules' }
        ]
      },
      {
        text: '达梦 DM8',
        collapsed: true,
        items: [
          { text: '① 集群部署与高可用架构', link: '/dameng-cluster' },
          { text: '② 业务对接规范', link: '/dameng-business' },
          { text: '③ 日常操作速查', link: '/dameng-daily-ops' },
          { text: '④ 监控告警建设', link: '/dameng-alerting' },
          { text: '⑤ 故障处理手册', link: '/dameng-troubleshooting' },
          { text: '⑥ 性能调优指南', link: '/dameng-tuning' },
          { text: '⑦ 巡检工作清单', link: '/dameng-inspection' },
          { text: '专项：实时归档 INVALID 与恢复', link: '/dameng-fault-archive-invalid' },
          { text: '专项：Takeover Force 组分裂', link: '/dameng-fault-takeover-force' },
          { text: '专项：DMDSC 共享存储抖动', link: '/dameng-fault-dmdsc-storage' }
        ]
      },
      {
        text: 'GoldenDB',
        collapsed: true,
        items: [
          { text: '① 集群部署与架构', link: '/goldendb-cluster' },
          { text: '② 业务对接规范', link: '/goldendb-business' },
          { text: '③ 日常操作速查', link: '/goldendb-daily-ops' },
          { text: '④ 监控告警建设', link: '/goldendb-alerting' },
          { text: '⑤ 故障处理手册', link: '/goldendb-troubleshooting' },
          { text: '⑥ 性能调优指南', link: '/goldendb-tuning' },
          { text: '⑦ 巡检工作清单', link: '/goldendb-inspection' },
          { text: '专项：跌破低水位分片只读', link: '/goldendb-fault-low-watermark' },
          { text: '专项：GTM 夯住与悬挂事务', link: '/goldendb-fault-gtm' },
          { text: '专项：分片键倾斜与跨分片 JOIN', link: '/goldendb-fault-shard-skew' }
        ]
      },
      {
        text: 'GaussDB',
        collapsed: true,
        items: [
          { text: '① 集群部署与架构', link: '/gaussdb-cluster' },
          { text: '② 业务对接规范', link: '/gaussdb-business' },
          { text: '③ 日常操作速查', link: '/gaussdb-daily-ops' },
          { text: '④ 监控告警建设', link: '/gaussdb-alerting' },
          { text: '⑤ 故障处理手册', link: '/gaussdb-troubleshooting' },
          { text: '⑥ 性能调优指南', link: '/gaussdb-tuning' },
          { text: '⑦ 巡检工作清单', link: '/gaussdb-inspection' },
          { text: '专项：分布键倾斜与 Streaming', link: '/gaussdb-fault-data-skew' },
          { text: '专项：2PC 残留事务持表锁', link: '/gaussdb-fault-2pc-residual' },
          { text: '专项：单 CN 连接打满与 gsql 报错', link: '/gaussdb-fault-cn-connection' }
        ]
      }
    ]
  }
]

// https://vitepress.dev/reference/site-config
export default defineConfig({
  title: "DevOps 知识库",
  description: "网络、Linux、云原生、云计算、DevOps、数据库、中间件、监控",
  // 移除导航栏明暗主题切换开关（顶层配置）
  appearance: false,
  themeConfig: {
    search: {
      provider: 'local'
    },
    
    // https://vitepress.dev/reference/default-theme-config
    nav: [
      { text: '🏠 首页', link: '/' },
      ...sidebar,
      { text: '获取支持', link: 'https://www.yunmax.cn/' }
    ],

    sidebar: sidebar,

    docFooter: {
      prev: '上一页',
      next: '下一页'
    },

    outline: {
      label: '页面导航',
      level: 'deep'
    },

    // lastUpdated: {
    //   text: '最后更新于',
    //   formatOptions: {
    //     dateStyle: 'short',
    //     timeStyle: 'medium'
    //   }
    // },

    returnToTopLabel: '返回顶部',
    sidebarMenuLabel: '菜单',
    darkModeSwitchLabel: '主题',
    lightModeSwitchTitle: '浅色模式',
    darkModeSwitchTitle: '深色模式',

    footer: {
      message: '基于 MIT 协议发行',
      copyright: 'Copyright © 2026-至今 DevOps 知识库'
    }
  }
})
