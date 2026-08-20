# DiffStudy Go Port

This folder contains a Go port of DiffStudy, designed to run alongside the original Bun/TypeScript source.

## Run

```bash
cd go-source
go mod tidy
go run ./cmd/diffstudy
```

## Test

```bash
cd go-source
go test ./...
```

## Commands

- `diffstudy` (interactive dashboard)
- `diffstudy local [--staged]`
- `diffstudy commit <sha> [--compare <sha2>]`
- `diffstudy branch <branch1> <branch2>`
- `diffstudy explain [--staged]`
- `diffstudy review [--staged]`
- `diffstudy summary [--staged]`
- `diffstudy export --format markdown|json|terminal [--staged]`
- `diffstudy history [-n 10]`
- `diffstudy web [-p 3000]`
- `diffstudy config`
- `diffstudy serve-mcp`
- `diffstudy update`

The Go port reuses the same `~/.diffstudy` config file format and compatible environment variables.
