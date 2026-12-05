import { defineConfig } from 'vitepress'

// 侧边栏配置
const sidebar = [
  {
    text: 'Network',
    items: [
      { text: 'M-LAG链路聚合', link: '/M-LAG' }
    ]
  },
  {
    text: 'Docker',
    items: [
      { text: 'Docker 运维命令', link: '/docker-ops' },
      { text: 'Docker 镜像加速', link: '/docker-mirror' },
      { text: 'Docker 故障处理手册', link: '/docker-troubleshooting' }
    ]
  },
  {
    text: 'Linux',
    items: [
      {
        text: 'Linux 运维实战',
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
          { text: '附：误删 /usr 目录恢复', link: '/linux-recovery' }
        ]
      }
    ]
  },
  {
    text: 'Kubernetes',
    items: [
      { text: 'Kubectl 日常命令', link: '/kubectl-command' },
      { text: 'K8s 存储 (PV/PVC/SC)', link: '/k8s-storage' },
      { text: 'K8s 监控告警建设', link: '/k8s-alerting' },
      { text: 'K8s 故障处理手册', link: '/k8s-troubleshooting' }
    ]
  },
  {
    text: '中间件',
    items: [
      {
        text: 'RocketMQ',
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
        items: [
          { text: '① 集群部署实战', link: '/tongweb-cluster' },
          { text: '③ 日常操作速查', link: '/tongweb-daily-ops' },
          { text: '④ 监控告警建设', link: '/tongweb-alerting' },
          { text: '⑤ 故障处理手册', link: '/tongweb-troubleshooting' },
          { text: '⑥ 性能调优指南', link: '/tongweb-tuning' }
        ]
      },
      {
        text: 'TongLink/Q',
        items: [
          { text: '① 集群部署实战', link: '/tonglinkq-cluster' },
          { text: '② 业务对接规范', link: '/tonglinkq-business' },
          { text: '③ 日常操作速查', link: '/tonglinkq-daily-ops' },
          { text: '④ 监控告警建设', link: '/tonglinkq-alerting' }
        ]
      }
    ]
  }
]

// https://vitepress.dev/reference/site-config
export default defineConfig({
  title: "DevOps 知识库",
  description: "网络、Linux、云原生、云计算、DevOps、数据库、中间件、监控",
  themeConfig: {
    search: {
      provider: 'local'
    },
    
    // https://vitepress.dev/reference/default-theme-config
    nav: [
      { text: '🏠 首页', link: '/' },
      ...sidebar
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
    
    socialLinks: [
      { icon: 'github', link: 'https://github.com/xlang8718/xlang8718.github.io' }
    ],

    footer: {
      message: '基于 MIT 协议发行',
      copyright: 'Copyright © 2026-至今 DevOps 知识库'
    }
  }
})
