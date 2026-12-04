import { createRoot } from "react-dom/client";

function App() {
  return <h1>Browser Testing</h1>;
}

createRoot(document.getElementById("root")!).render(<App />);
