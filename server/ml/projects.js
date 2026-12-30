/**
 * Public projects whose history the bug-risk model learns from and is judged on. They were chosen before the first
 * result was seen: libraries and applications, in JavaScript, TypeScript, Python and Go, some busy and some quiet.
 * The model and its settings are chosen on `training` alone. `test` is only for the final judgement.
 *
 * Three of the `test` projects turned out to have too few bug fixes to be measured, which left five. `confirmation` was
 * added after that result, with the model unchanged, and named before any of its projects was looked at: busier
 * projects, and languages the model had not been trained on (PHP, Ruby, Java and Kotlin).
 */
export const PROJECTS = {
  training: [
    'expressjs/express', 'axios/axios', 'sindresorhus/got', 'fastify/fastify', 'honojs/hono', 'colinhacks/zod', 'pallets/flask',
    'pallets/click', 'encode/httpx', 'encode/starlette', 'celery/celery', 'louislam/uptime-kuma', 'umami-software/umami', 'healthchecks/healthchecks',
  ],
  test: [
    'koajs/koa', 'socketio/socket.io', 'reduxjs/redux-toolkit', 'psf/requests', 'marshmallow-code/marshmallow', 'encode/django-rest-framework',
    'actualbudget/actual', 'usememos/memos',
  ],
  confirmation: [
    'nestjs/nest', 'vitejs/vite', 'trpc/trpc', 'TanStack/query', 'excalidraw/excalidraw', 'hoppscotch/hoppscotch', 'docmost/docmost',
    'gin-gonic/gin', 'gofiber/fiber', 'pydantic/pydantic', 'aio-libs/aiohttp', 'scrapy/scrapy', 'wagtail/wagtail',
    'paperless-ngx/paperless-ngx', 'mealie-recipes/mealie', 'sidekiq/sidekiq', 'laravel/framework', 'square/okhttp',
  ],
};
