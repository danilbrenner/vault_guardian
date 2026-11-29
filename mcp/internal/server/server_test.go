package server

import (
	"context"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"
)

func TestServerRespondsToPing(t *testing.T) {
	s := New(slog.New(slog.DiscardHandler), nil)

	ctx := context.Background()
	serverTransport, clientTransport := mcp.NewInMemoryTransports()
	if _, err := s.Connect(ctx, serverTransport, nil); err != nil {
		t.Fatalf("connect server: %v", err)
	}

	client := mcp.NewClient(&mcp.Implementation{Name: "test", Version: "v0.0.1"}, nil)
	session, err := client.Connect(ctx, clientTransport, nil)
	if err != nil {
		t.Fatalf("connect client: %v", err)
	}
	t.Cleanup(func() { _ = session.Close() })

	tools, err := session.ListTools(ctx, nil)
	if err != nil {
		t.Fatalf("list tools: %v", err)
	}
	names := make([]string, len(tools.Tools))
	for i, tool := range tools.Tools {
		names[i] = tool.Name
	}
	slices.Sort(names)
	if strings.Join(names, ",") != "cache_status,force_sync,get_duplicates,get_item,list_items,ping" {
		t.Fatalf("tools = %#v", names)
	}
	if init := session.InitializeResult(); init == nil || strings.Contains(init.Instructions, "No vault tools") {
		t.Fatalf("instructions = %#v", init)
	}

	res, err := session.CallTool(ctx, &mcp.CallToolParams{Name: "ping"})
	if err != nil {
		t.Fatalf("call ping: %v", err)
	}
	if res.IsError {
		t.Fatalf("ping returned a tool error: %#v", res)
	}
}

func TestConfiguredDirs(t *testing.T) {
	t.Run("defaults", func(t *testing.T) {
		t.Setenv(dataDirEnv, "")
		t.Setenv(secretsDirEnv, "")

		dataDir, secretsDir := configuredDirs()
		if dataDir != defaultDataDir || secretsDir != defaultSecretsDir {
			t.Fatalf("configuredDirs() = (%q, %q), want (%q, %q)", dataDir, secretsDir, defaultDataDir, defaultSecretsDir)
		}
	})

	t.Run("environment overrides", func(t *testing.T) {
		t.Setenv(dataDirEnv, "/custom/data")
		t.Setenv(secretsDirEnv, "/custom/secrets")

		dataDir, secretsDir := configuredDirs()
		if dataDir != "/custom/data" || secretsDir != "/custom/secrets" {
			t.Fatalf("configuredDirs() = (%q, %q), want (%q, %q)", dataDir, secretsDir, "/custom/data", "/custom/secrets")
		}
	})
}

func TestHTTPServerRespondsToPing(t *testing.T) {
	logger := slog.New(slog.DiscardHandler)
	server := New(logger, nil)
	handler := mcp.NewStreamableHTTPHandler(func(*http.Request) *mcp.Server {
		return server
	}, &mcp.StreamableHTTPOptions{Logger: logger})
	httpServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/mcp" {
			http.NotFound(w, r)
			return
		}
		handler.ServeHTTP(w, r)
	}))
	t.Cleanup(httpServer.Close)

	ctx := context.Background()
	client := mcp.NewClient(&mcp.Implementation{Name: "test", Version: "v0.0.1"}, nil)
	session, err := client.Connect(ctx, &mcp.StreamableClientTransport{Endpoint: httpServer.URL + "/mcp"}, nil)
	if err != nil {
		t.Fatalf("connect client: %v", err)
	}
	t.Cleanup(func() { _ = session.Close() })

	res, err := session.CallTool(ctx, &mcp.CallToolParams{Name: "ping"})
	if err != nil {
		t.Fatalf("call ping: %v", err)
	}
	if res.IsError {
		t.Fatalf("ping returned a tool error: %#v", res)
	}
}

func TestRunStartsWithoutOTLPEndpoint(t *testing.T) {
	t.Setenv("OTEL_EXPORTER_OTLP_ENDPOINT", "")

	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("reserve address: %v", err)
	}
	addr := listener.Addr().String()
	if err := listener.Close(); err != nil {
		t.Fatalf("release address: %v", err)
	}
	t.Setenv("MCP_ADDR", addr)

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- Run(ctx) }()

	deadline := time.Now().Add(3 * time.Second)
	for {
		conn, err := net.DialTimeout("tcp", addr, 50*time.Millisecond)
		if err == nil {
			_ = conn.Close()
			break
		}
		if time.Now().After(deadline) {
			cancel()
			t.Fatalf("MCP did not start: %v", err)
		}
		time.Sleep(10 * time.Millisecond)
	}
	cancel()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("Run returned an error: %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("Run did not stop after context cancellation")
	}
}
