# 协作平台（中心验证版）

当前阶段用 Mattermost Team Edition 快速验证中心协作：
群聊、线程回复、文件/图片上传、搜索、@ 成员和通知由 Mattermost 提供。
后续的 Super-agent、部门知识库和设备端诊断作为独立服务接入。

## 当前验证实例

- 已在内部网络部署验证实例；访问地址不在此公开仓库中记录
- 容器：`dept-mm`（Mattermost）、`dept-mm-pg`（PostgreSQL）
- 网络：`dept-mm-net`
- 数据卷：`dept-mm-pgdata`、`dept-mm-data`、`dept-mm-config`、`dept-mm-logs`

管理员凭据保存在本地 `ADMIN_CREDENTIALS.txt`，不纳入 Git。

## 部署文件

- `.env.example`：环境变量模板；复制为 `.env` 后填写真实值
- `docker-compose.yml`：可复现的 Mattermost + PostgreSQL 部署定义
- 当前实际运行的容器是用 `docker run` 启动的；若改用 Compose，请先停止现有容器

## 与知识库的关系

知识库在独立仓库中维护，不随本仓库分发。
平台目前只承载聊天和附件；把聊天、上传文件、图片接入知识库是下一步工作。
本仓库不得提交知识库正文、管理员凭据或任何密钥。

## 下一步

1. 接入 Super-agent bot，基于独立知识库做带引用的回答
2. 把聊天和附件收进知识库的 `raw/`，经 Owner 确认后编译到 `wiki/`
3. 增加设备端 Adapter：设备只读日志/图片/配置，连接中心服务
