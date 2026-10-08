import React from "react";
import { ShinyButton } from "@/components/ui/shiny-button";

export default function DemoOne() {
  return (
    <div style={{ minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center" }}>
      <ShinyButton onClick={() => alert("Button clicked!")}>Get unlimited access</ShinyButton>
    </div>
  );
}
