import "@fontsource-variable/onest/index.css";
import "@fontsource-variable/unbounded/index.css";
import "./styles.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { PageBoundary } from "./components/Boundary";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <PageBoundary>
      <App />
    </PageBoundary>
  </StrictMode>,
);
