.PHONY: up down logs build typecheck dev migrate seed test clean

up:
	docker compose up -d --build

down:
	docker compose down -v

logs:
	docker compose logs -f app

build:
	npm run build

typecheck:
	npm run typecheck

dev:
	npm run dev

migrate:
	npm run migrate

seed:
	npm run seed

test:
	npm run test:integration

clean:
	rm -rf dist coverage
