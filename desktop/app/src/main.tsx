import React from "react";
import ReactDOM from "react-dom/client";
import App from "./app/App";
import { ErrorBoundary } from "./widgets/ErrorBoundary";
import "@fontsource-variable/geist";
import "./index.css";

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    {/* Root boundary: the per-view boundaries inside App catch a broken panel,
        this one catches a failure in the shell itself. */}
    <ErrorBoundary label="CodeVeen">
      <App />
    </ErrorBoundary>
  </React.StrictMode>,
);
