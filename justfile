
# List commands.
default:
    @just --list

# Run the MCP server over Streamable HTTP at http://localhost:8080/mcp.
# Source mcp/.env in this shell so BW_DATA_DIR is set before the process starts.
run-mcp:
    cd mcp && if [ -f .env ]; then set -a && . .env && set +a && echo "loaded .env BW_DATA_DIR=${BW_DATA_DIR-} BW_MCP_DIR=${BW_MCP_DIR-}"; else echo ".env not found; BW_DATA_DIR defaults to /var/lib/bw and BW_MCP_DIR to /var/lib/bw-mcp" >&2; fi  && npm start

# Run the Telegram agent. Copy agent/.env.example to agent/.env first.
run-agent:
    cd agent && if [ -f .env ]; then set -a && . .env && set +a && echo "loaded .env AGENT_DATA_DIR=${AGENT_DATA_DIR-} MCP_BASE_URL=${MCP_BASE_URL-}"; else echo ".env not found; required agent settings must be provided in the environment" >&2; fi && npm start

# Start the MCP Inspector web UI with the local MCP server preconfigured.
inspect-mcp:
    npx --yes @modelcontextprotocol/inspector --server-url http://localhost:8080/mcp --transport http

# Run MCP server tests.
test-mcp:
    cd mcp && npm test

# Run agent tests.
test-agent:
    cd agent && npm test
