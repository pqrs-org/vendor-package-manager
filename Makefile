.DEFAULT_GOAL := update

.PHONY: check install lint format format-check test update audit

check:
	pnpm check

install:
	pnpm install --frozen-lockfile

lint:
	pnpm lint

format:
	pnpm format

format-check:
	pnpm format:check

test:
	pnpm test

update:
	node src/update-catalog.ts

audit:
	pnpm audit
