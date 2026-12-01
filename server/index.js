'use strict';

/**
 * HTTP 服务启动入口。
 *   PORT=3000 node server/index.js
 * 数据保存在内存中，重启即回到种子状态；金额单位为“分”。
 */

const { createServer } = require('./app.js');

const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || '0.0.0.0';

const server = createServer();
server.listen(port, host, () => {
  console.log(`公益服务平台模拟服务已启动: http://${host}:${port}`);
  console.log('GET /api/demo 查看演示数据与示例请求');
  console.log('GET /api/health 健康检查');
});
