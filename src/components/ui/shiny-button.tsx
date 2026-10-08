import React from "react";
import "./shiny-button.css";

export interface ShinyButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
  children: React.ReactNode;
  onClick?: (event: React.MouseEvent<HTMLButtonElement>) => void;
  className?: string;
  disabled?: boolean;
  loading?: boolean;
}

export function ShinyButton({
  children,
  onClick,
  className = "",
  disabled = false,
  loading = false,
  type = "button",
  ...props
}: ShinyButtonProps) {
  return (
    <button
      type={type}
      className={`shiny-cta ${disabled || loading ? "is-disabled" : ""} ${className}`.trim()}
      onClick={disabled || loading ? undefined : onClick}
      disabled={disabled || loading}
      {...props}
    >
      <span className="shiny-content">{children}</span>
    </button>
  );
}

export default ShinyButton;
