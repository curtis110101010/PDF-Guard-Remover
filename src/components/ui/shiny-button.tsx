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
  const isActuallyDisabled = disabled && !loading;
  return (
    <button
      type={type}
      className={`shiny-cta ${isActuallyDisabled ? "is-disabled" : ""} ${loading ? "is-loading" : ""} ${className}`.trim()}
      onClick={isActuallyDisabled || loading ? undefined : onClick}
      disabled={isActuallyDisabled}
      aria-busy={loading}
      {...props}
    >
      <span className="shiny-content">{children}</span>
    </button>
  );
}

export default ShinyButton;
