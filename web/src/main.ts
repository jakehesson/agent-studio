import "./styles/tokens.css";
import "./styles/base.css";
import "./styles/studio.css";
import "./styles/views.css";
import "./styles/responsive.css";

import { bootstrapAuthTokenFromHash } from "./api.js";
import { AgentStudioApp } from "./app.js";

bootstrapAuthTokenFromHash();

const mountEl = document.getElementById("app");
if (mountEl) {
  new AgentStudioApp(mountEl);
}
