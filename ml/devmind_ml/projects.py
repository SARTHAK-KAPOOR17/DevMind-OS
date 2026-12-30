"""Which projects are for what. `KNOWN` were used for earlier versions and may be learned from. `UNSEEN` were chosen
before the first training and are looked at once, at the very end."""

KNOWN = """
expressjs/express axios/axios sindresorhus/got fastify/fastify honojs/hono colinhacks/zod pallets/flask pallets/click encode/httpx
encode/starlette celery/celery louislam/uptime-kuma umami-software/umami healthchecks/healthchecks koajs/koa socketio/socket.io
reduxjs/redux-toolkit psf/requests marshmallow-code/marshmallow encode/django-rest-framework actualbudget/actual usememos/memos
nestjs/nest vitejs/vite trpc/trpc TanStack/query excalidraw/excalidraw hoppscotch/hoppscotch docmost/docmost gin-gonic/gin
gofiber/fiber pydantic/pydantic aio-libs/aiohttp scrapy/scrapy wagtail/wagtail paperless-ngx/paperless-ngx mealie-recipes/mealie
sidekiq/sidekiq laravel/framework square/okhttp
""".split()

UNSEEN = """
Automattic/mongoose knex/knex sequelize/sequelize apollographql/apollo-server jestjs/jest mochajs/mocha pinojs/pino outline/outline
date-fns/date-fns psf/black python-poetry/poetry tornadoweb/tornado pallets/werkzeug sqlalchemy/sqlalchemy mitmproxy/mitmproxy
locustio/locust redis/redis-py saleor/saleor
""".split()
