import { Component, type ErrorInfo, type ReactNode } from "react";

type AppErrorBoundaryProps = {
  children: ReactNode;
};

type AppErrorBoundaryState = {
  error: Error | null;
};

export class AppErrorBoundary extends Component<AppErrorBoundaryProps, AppErrorBoundaryState> {
  override state: AppErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): AppErrorBoundaryState {
    return { error };
  }

  override componentDidCatch(error: Error, info: ErrorInfo) {
    console.error("VisionTrack failed to render", error, info.componentStack);
  }

  override render() {
    if (!this.state.error) return this.props.children;

    return (
      <main
        role="alert"
        style={{
          boxSizing: "border-box",
          minHeight: "100vh",
          padding: "clamp(24px, 8vw, 96px)",
          background: "#121212",
          color: "#f5f5f5",
          fontFamily: "system-ui, sans-serif",
        }}
      >
        <section style={{ maxWidth: 680, margin: "10vh auto" }}>
          <p style={{ color: "#f5b727", fontFamily: "monospace", letterSpacing: "0.12em" }}>
            APPLICATION ERROR
          </p>
          <h1>VisionTrack AI could not start</h1>
          <p>The application encountered an unexpected rendering error.</p>
          <pre
            style={{
              overflowWrap: "anywhere",
              whiteSpace: "pre-wrap",
              padding: 16,
              border: "1px solid #444",
              background: "#1b1b1b",
              color: "#fca5a5",
            }}
          >
            {this.state.error.message || "No error message was provided."}
          </pre>
          <button
            type="button"
            onClick={() => window.location.reload()}
            style={{
              minHeight: 44,
              padding: "10px 16px",
              border: 0,
              background: "#f5b727",
              color: "#121212",
              fontWeight: 700,
              cursor: "pointer",
            }}
          >
            Reload App
          </button>
        </section>
      </main>
    );
  }
}
