import 'reflect-metadata';
import { Catch, HttpException, Logger } from '@nestjs/common';
import type { ArgumentsHost } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter } from '@nestjs/platform-fastify';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { FastifyReply } from 'fastify';
import { AppModule } from './app.module.ts';

@Catch()
class HttpErrorFilter {
  catch(error: unknown, host: ArgumentsHost) {
    const reply = host.switchToHttp().getResponse<FastifyReply>();
    if (reply.sent) return;
    if (error instanceof HttpException) {
      const response = error.getResponse();
      const status = error.getStatus();
      if (typeof response === 'object' && 'code' in response) return reply.code(status).send(response);
      return reply.code(status).send({ code: 'http_' + status, message: error.message, retryable: status >= 500 });
    }
    const status = error && typeof error === 'object' && 'statusCode' in error ? Number(error.statusCode) : 500;
    if (status >= 400 && status < 500) {
      return reply.code(status).send({ code: 'invalid_request', message: '无法读取请求', retryable: false });
    }
    Logger.error(error instanceof Error ? error.name : '未知异常', undefined, 'HTTP');
    return reply.code(500).send({ code: 'internal_error', message: '服务暂时不可用', retryable: true });
  }
}

const port = Number(process.env.API_PORT ?? 3000);
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('API_PORT 必须为有效端口号');
const host = process.env.API_HOST ?? '127.0.0.1';
const mode = process.env.APP_MODE ?? 'local';
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);
if (mode === 'local' && (process.env.NODE_ENV === 'production' || !LOOPBACK_HOSTS.has(host))) {
  throw new Error('local 免登模式仅允许在非 production 环境的回环地址（127.0.0.1 / localhost）启动');
}

const app = await NestFactory.create<NestFastifyApplication>(
  AppModule,
  // 兼容 F42 最大 10 MiB 分片的 Base64 JSON 封装（~14 MiB）
  new FastifyAdapter({ forceCloseConnections: true, bodyLimit: 18 * 1024 * 1024 }),
);
app.setGlobalPrefix('api');
app.useGlobalFilters(new HttpErrorFilter());
app.enableShutdownHooks();
await app.listen(port, host);
console.info('STUDIO_API_URL=' + await app.getUrl());
