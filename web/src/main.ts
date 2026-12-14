import "./styles/tokens.css";
import "./styles/base.css";
import "./styles/studio.css";
import "./styles/views.css";
import "./styles/usage.css";
import "./styles/team.css";
import "./styles/board.css";
import "./styles/mockups.css";
import "./styles/doctor.css";
import "./styles/responsive.css";

import { bootstrapAuthTokenFromHash } from "./api.js";
import { AgentStudioApp } from "./app.js";
import { initTheme } from "./utils/theme.js";

initTheme();
bootstrapAuthTokenFromHash();

const mountEl = document.getElementById("app");
if (mountEl) {
  new AgentStudioApp(mountEl);
}
