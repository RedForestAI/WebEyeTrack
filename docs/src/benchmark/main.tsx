import { createRoot } from "react-dom/client";
import "../index.css";
import BenchmarkApp from "./BenchmarkApp";

// No StrictMode: double-invoked effects would start two trackers at once and
// skew the measurements.
createRoot(document.getElementById("root")!).render(<BenchmarkApp />);
