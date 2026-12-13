.PHONY: build test

build:
	npm ci --prefix web
	npm run build --prefix web
	CGO_ENABLED=0 go build -trimpath -o bin/web-ide .

test:
	go test ./...
