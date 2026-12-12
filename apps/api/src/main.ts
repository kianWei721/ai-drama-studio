import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter } from '@nestjs/platform-fastify';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { AppModule } from './app.module.ts';

const port = Number(process.env.API_PORT ?? 3000);
if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error('API_PORT 必须为有效端口号');

const app = await NestFactory.create<NestFastifyApplication>(AppModule, new FastifyAdapter());
app.setGlobalPrefix('api');
app.enableShutdownHooks();
await app.listen(port, process.env.API_HOST ?? '127.0.0.1');
