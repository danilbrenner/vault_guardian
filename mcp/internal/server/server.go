// Package server builds the Vault Guardian MCP server.
package server

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"time"

	"bw-mcp/internal/bw"
	"bw-mcp/internal/cache"
	"bw-mcp/internal/secrets"
	"bw-mcp/internal/telemetry"

	"github.com/modelcontextprotocol/go-sdk/mcp"
	"go.opentelemetry.io/otel/codes"
)

const (
	name              = "bw-mcp"
	title             = "Vault Guardian"
	version           = "0.1.0"
	address           = ":8080"
	path              = "/mcp"
	defaultDataDir    = "/var/lib/bw"
	defaultSecretsDir = "/run/secrets"
	dataDirEnv        = "BW_DATA_DIR"
	secretsDirEnv     = "BW_SECRETS_DIR"
	instructions      = "Vault Guardian reports metadata for a local Bitwarden vault. Tools return item id, name, folder, and age in days. They do not return passwords."
)

// New returns a configured MCP server. logger and store may be nil.
// A nil store leaves the vault tools registered; calls then return an error.
func New(logger *slog.Logger, store *cache.Cache) *mcp.Server {
	s := mcp.NewServer(&mcp.Implementation{
		Name:        name,
		Title:       title,
		Version:     version,
		Description: "Local MCP server for Vault Guardian.",
	}, &mcp.ServerOptions{
		Instructions: instructions,
		Logger:       logger,
	})
	registerTools(s, store)
	return s
}

// Run serves the server over Streamable HTTP until ctx is cancelled.
func Run(ctx context.Context) error {
	provider, err := telemetry.Setup(ctx)
	if err != nil {
		return err
	}
	defer func() {
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if provider.Shutdown(shutdownCtx) != nil {
			slog.Warn("telemetry shutdown failed")
		}
	}()
	ctx, serveSpan := telemetry.StartServe(ctx)
	defer serveSpan.End()

	// The data directory is private to this container and must already exist.
	dataDir, secretsDir := configuredDirs()
	cli := &bw.CLI{Runner: bw.ExecRunner{}, DataDir: dataDir}
	store := cache.New(cli, secrets.NewFileSource(secretsDir), time.Now)

	logger := slog.New(slog.NewTextHandler(os.Stderr, nil))
	mcpLogger := slog.New(slog.DiscardHandler)
	addr := os.Getenv("MCP_ADDR")
	if addr == "" {
		addr = address
	}

	mcpServer := New(mcpLogger, store)
	handler := mcp.NewStreamableHTTPHandler(func(*http.Request) *mcp.Server {
		return mcpServer
	}, &mcp.StreamableHTTPOptions{Logger: mcpLogger})
	mux := http.NewServeMux()
	mux.Handle(path, observeSessionFailures(logger, handler))

	httpServer := &http.Server{
		Addr:              addr,
		Handler:           mux,
		ReadHeaderTimeout: 5 * time.Second,
	}
	serverErr := make(chan error, 1)
	go func() {
		serverErr <- httpServer.ListenAndServe()
	}()
	logger.Info("MCP server listening", "endpoint", path)

	select {
	case err := <-serverErr:
		if errors.Is(err, http.ErrServerClosed) {
			return nil
		}
		serveSpan.SetStatus(codes.Error, "MCP serve failed")
		return err
	case <-ctx.Done():
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := httpServer.Shutdown(shutdownCtx); err != nil {
			serveSpan.SetStatus(codes.Error, "MCP shutdown failed")
			return err
		}
		if err := <-serverErr; !errors.Is(err, http.ErrServerClosed) {
			serveSpan.SetStatus(codes.Error, "MCP serve failed")
			return err
		}
		return nil
	}
}

func configuredDirs() (string, string) {
	dataDir := os.Getenv(dataDirEnv)
	if dataDir == "" {
		dataDir = defaultDataDir
	}

	secretsDir := os.Getenv(secretsDirEnv)
	if secretsDir == "" {
		secretsDir = defaultSecretsDir
	}

	return dataDir, secretsDir
}
