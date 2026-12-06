#!/bin/bash
set -e

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "📦 Hämtar senaste versionen från git..."
cd "$REPO_DIR"
git pull

echo "🔨 Bygger och startar om container..."
docker compose up -d --build   # (kör "docker compose build --no-cache" först om basimagerna ska hämtas om)

echo "✅ Klart!"
docker compose ps
