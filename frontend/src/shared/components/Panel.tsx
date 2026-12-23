import React from 'react';

interface PanelProps {
  children: React.ReactNode;
  className?: string;
  style?: React.CSSProperties;
}

export function Panel({ children, className = '', style }: PanelProps) {
  return (
    <div
      className={className}
      style={{
        background: 'var(--surface)',
        border: '1px solid var(--border)',
        borderRadius: 'var(--radius-lg)',
        transition: 'border-color var(--dur) var(--ease)',
        ...style,
      }}
    >
      {children}
    </div>
  );
}

export default Panel;
