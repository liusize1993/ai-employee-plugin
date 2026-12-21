import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@liusize1993/apple-design/style.css";
import App from "./App";
import "./app.css";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
