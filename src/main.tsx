import { createRoot } from "react-dom/client";
import { Projects } from "./Projects";
import { android } from "./native";
import "./styles.css";

const root = document.getElementById("root")!;
root.dataset.platform = android ? "android" : "windows";
createRoot(root).render(<Projects />);
