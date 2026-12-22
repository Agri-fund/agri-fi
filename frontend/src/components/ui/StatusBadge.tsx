import React from 'react';

export type StatusType =
  | 'success'
  | 'warning'
  | 'error'
  | 'info'
  | 'pending'
  | 'neutral'
  | 'active'
  | 'inactive';

export type StatusSize = 'sm' | 'md' | 'lg';

export interface StatusBadgeProps {
  /** Semantic status to display. */
  status: StatusType;
  /** Optional custom label overriding the default status label. */
  label?: string;
  /** Size variant. */
  size?: StatusSize;
  /** Show only the icon (label remains available to assistive tech). */
  iconOnly?: boolean;
  /** Additional class names. */
  className?: string;
  /** Optional test id. */
  'data-testid'?: string;
}

interface StatusConfig {
  label: string;
  icon: React.ReactNode;
  /** Tailwind classes for the badge container (light + dark + high-contrast aware). */
  containerClass: string;
  /** Tailwind classes for the icon. */
  iconClass: string;
  /** Tailwind classes for the text. */
  textClass: string;
}

/**
 * Inline SVG icons so status is never communicated by color alone.
 * Each icon has a distinct shape for color-blind and high-contrast users.
 */
const CheckIcon: React.FC<{ className?: string }> = ({ className }) => (
  <svg
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
    focusable="false"
    className={className}
  >
    <path d="M3 8.5l3.2 3.2L13 4.8" />
  </svg>
);

const WarningIcon: React.FC<{ className?: string }> = ({ className }) => (
  <svg
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
    focusable="false"
    className={className}
  >
    <path d="M8 2.2L14.4 13.4H1.6L8 2.2z" />
    <path d="M8 6.4v3.2" />
    <circle cx="8" cy="11.4" r="0.6" fill="currentColor" stroke="none" />
  </svg>
);

const ErrorIcon: React.FC<{ className?: string }> = ({ className }) => (
  <svg
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    aria-hidden="true"
    focusable="false"
    className={className}
  >
    <path d="M4 4l8 8M12 4l-8 8" />
  </svg>
);

const InfoIcon: React.FC<{ className?: string }> = ({ className }) => (
  <svg
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
    focusable="false"
    className={className}
  >
    <circle cx="8" cy="8" r="6" />
    <path d="M8 7.2v3.6" />
    <circle cx="8" cy="5" r="0.6" fill="currentColor" stroke="none" />
  </svg>
);

const PendingIcon: React.FC<{ className?: string }> = ({ className }) => (
  <svg
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.8"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
    focusable="false"
    className={className}
  >
    <circle cx="8" cy="8" r="6" />
    <path d="M8 4.6V8l2.4 1.6" />
  </svg>
);

const NeutralIcon: React.FC<{ className?: string }> = ({ className }) => (
  <svg
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    strokeLinecap="round"
    aria-hidden="true"
    focusable="false"
    className={className}
  >
    <path d="M4 8h8" />
  </svg>
);

const ActiveIcon: React.FC<{ className?: string }> = ({ className }) => (
  <svg
    viewBox="0 0 16 16"
    fill="currentColor"
    aria-hidden="true"
    focusable="false"
    className={className}
  >
    <circle cx="8" cy="8" r="4" />
  </svg>
);

const InactiveIcon: React.FC<{ className?: string }> = ({ className }) => (
  <svg
    viewBox="0 0 16 16"
    fill="none"
    stroke="currentColor"
    strokeWidth="2"
    aria-hidden="true"
    focusable="false"
    className={className}
  >
    <circle cx="8" cy="8" r="4" />
  </svg>
);

/**
 * Semantic status tokens. Colors are paired with icons and labels so meaning
 * is never conveyed by color alone. Classes include light, dark, and
 * high-contrast (`contrast-more:`) variants with WCAG AA/AAA-safe contrast.
 */
export const STATUS_CONFIG: Record<StatusType, StatusConfig> = {
  success: {
    label: 'Success',
    icon: <CheckIcon />,
    containerClass:
      'bg-emerald-50 text-emerald-800 border-emerald-300 ' +
      'dark:bg-emerald-950 dark:text-emerald-200 dark:border-emerald-700 ' +
      'contrast-more:bg-white contrast-more:text-black contrast-more:border-black',
    iconClass: 'text-emerald-700 dark:text-emerald-300 contrast-more:text-black',
    textClass: 'text-emerald-800 dark:text-emerald-200 contrast-more:text-black',
  },
  warning: {
    label: 'Warning',
    icon: <WarningIcon />,
    containerClass:
      'bg-amber-50 text-amber-900 border-amber-400 ' +
      'dark:bg-amber-950 dark:text-amber-200 dark:border-amber-600 ' +
      'contrast-more:bg-white contrast-more:text-black contrast-more:border-black',
    iconClass: 'text-amber-700 dark:text-amber-300 contrast-more:text-black',
    textClass: 'text-amber-900 dark:text-amber-200 contrast-more:text-black',
  },
  error: {
    label: 'Error',
    icon: <ErrorIcon />,
    containerClass:
      'bg-red-50 text-red-800 border-red-400 ' +
      'dark:bg-red-950 dark:text-red-200 dark:border-red-600 ' +
      'contrast-more:bg-white contrast-more:text-black contrast-more:border-black',
    iconClass: 'text-red-700 dark:text-red-300 contrast-more:text-black',
    textClass: 'text-red-800 dark:text-red-200 contrast-more:text-black',
  },
  info: {
    label: 'Info',
    icon: <InfoIcon />,
    containerClass:
      'bg-sky-50 text-sky-800 border-sky-300 ' +
      'dark:bg-sky-950 dark:text-sky-200 dark:border-sky-700 ' +
      'contrast-more:bg-white contrast-more:text-black contrast-more:border-black',
    iconClass: 'text-sky-700 dark:text-sky-300 contrast-more:text-black',
    textClass: 'text-sky-800 dark:text-sky-200 contrast-more:text-black',
  },
  pending: {
    label: 'Pending',
    icon: <PendingIcon />,
    containerClass:
      'bg-violet-50 text-violet-800 border-violet-300 ' +
      'dark:bg-violet-950 dark:text-violet-200 dark:border-violet-700 ' +
      'contrast-more:bg-white contrast-more:text-black contrast-more:border-black',
    iconClass: 'text-violet-700 dark:text-violet-300 contrast-more:text-black',
    textClass: 'text-violet-800 dark:text-violet-200 contrast-more:text-black',
  },
  neutral: {
    label: 'Neutral',
    icon: <NeutralIcon />,
    containerClass:
      'bg-slate-100 text-slate-800 border-slate-300 ' +
      'dark:bg-slate-800 dark:text-slate-200 dark:border-slate-600 ' +
      'contrast-more:bg-white contrast-more:text-black contrast-more:border-black',
    iconClass: 'text-slate-700 dark:text-slate-300 contrast-more:text-black',
    textClass: 'text-slate-800 dark:text-slate-200 contrast-more:text-black',
  },
  active: {
    label: 'Active',
    icon: <ActiveIcon />,
    containerClass:
      'bg-green-50 text-green-800 border-green-300 ' +
      'dark:bg-green-950 dark:text-green-200 dark:border-green-700 ' +
      'contrast-more:bg-white contrast-more:text-black contrast-more:border-black',
    iconClass: 'text-green-700 dark:text-green-300 contrast-more:text-black',
    textClass: 'text-green-800 dark:text-green-200 contrast-more:text-black',
  },
  inactive: {
    label: 'Inactive',
    icon: <InactiveIcon />,
    containerClass:
      'bg-gray-100 text-gray-700 border-gray-300 ' +
      'dark:bg-gray-800 dark:text-gray-300 dark:border-gray-600 ' +
      'contrast-more:bg-white contrast-more:text-black contrast-more:border-black',
    iconClass: 'text-gray-600 dark:text-gray-400 contrast-more:text-black',
    textClass: 'text-gray-700 dark:text-gray-300 contrast-more:text-black',
  },
};

const SIZE_CLASSES: Record<StatusSize, { container: string; icon: string; text: string }> = {
  sm: {
    container: 'gap-1 px-1.5 py-0.5 text-xs',
    icon: 'h-3 w-3',
    text: 'text-xs',
  },
  md: {
    container: 'gap-1.5 px-2 py-0.5 text-sm',
    icon: 'h-3.5 w-3.5',
    text: 'text-sm',
  },
  lg: {
    container: 'gap-2 px-2.5 py-1 text-base',
    icon: 'h-4 w-4',
    text: 'text-base',
  },
};

/**
 * StatusBadge renders a semantic status indicator with an icon and text label
 * so status is never communicated by color alone. Supports light, dark, and
 * high-contrast modes via semantic tokens.
 */
export const StatusBadge: React.FC<StatusBadgeProps> = ({
  status,
  label,
  size = 'md',
  iconOnly = false,
  className = '',
  'data-testid': dataTestId,
}) => {
  const config = STATUS_CONFIG[status];
  const sizeClasses = SIZE_CLASSES[size];
  const displayLabel = label ?? config.label;

  return (
    <span
      role="status"
      data-status={status}
      data-testid={dataTestId ?? `status-badge-${status}`}
      className={[
        'inline-flex items-center rounded-full border font-medium whitespace-nowrap',
        config.containerClass,
        sizeClasses.container,
        className,
      ]
        .filter(Boolean)
        .join(' ')}
    >
      <span
        className={['inline-flex shrink-0 items-center justify-center', config.iconClass, sizeClasses.icon].join(' ')}
        aria-hidden="true"
      >
        {config.icon}
      </span>
      {iconOnly ? (
        <span className="sr-only">{displayLabel}</span>
      ) : (
        <span className={['leading-none', config.textClass, sizeClasses.text].join(' ')}>{displayLabel}</span>
      )}
    </span>
  );
};

export interface StatusIndicatorProps {
  /** Semantic status to display. */
  status: StatusType;
  /** Optional custom label overriding the default status label. */
  label?: string;
  /** Size variant. */
  size?: StatusSize;
  /** Additional class names. */
  className?: string;
  /** Optional test id. */
  'data-testid'?: string;
}

/**
 * StatusIndicator is a compact dot-style indicator that still pairs the color
 * with a distinct icon shape and an accessible text label.
 */
export const StatusIndicator: React.FC<StatusIndicatorProps> = ({
  status,
  label,
  size = 'md',
  className = '',
  'data-testid': dataTestId,
}) => {
  const config = STATUS_CONFIG[status];
  const sizeClasses = SIZE_CLASSES[size];
  const displayLabel = label ?? config.label;

  return (
    <span
      role="status"
      data-status={status}
      data-testid={dataTestId ?? `status-indicator-${status}`}
      className={['inline-flex items-center gap-1.5', className].filter(Boolean).join(' ')}
    >
      <span
        className={['inline-flex shrink-0 items-center justify-center', config.iconClass, sizeClasses.icon].join(' ')}
        aria-hidden="true"
      >
        {config.icon}
      </span>
      <span className={['leading-none', config.textClass, sizeClasses.text].join(' ')}>{displayLabel}</span>
    </span>
  );
};

export default StatusBadge;