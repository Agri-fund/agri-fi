import type { Config } from 'tailwindcss';

const config: Config = {
  content: [
    './src/pages/**/*.{js,ts,jsx,tsx,mdx}',
    './src/components/**/*.{js,ts,jsx,tsx,mdx}',
    './src/app/**/*.{js,ts,jsx,tsx,mdx}',
  ],
  // #1170 — dark utilities follow the `dark` class that next-themes writes on
  // <html>, so the user's explicit choice always wins over the OS preference.
  darkMode: ['class'],
  theme: {
    extend: {
      fontFamily: {
        sans: ['var(--font-inter)', 'Inter', 'system-ui', 'sans-serif'],
      },
      colors: {
        primary: {
          DEFAULT: 'hsl(var(--color-primary) / <alpha-value>)',
          foreground: 'hsl(var(--color-primary-foreground) / <alpha-value>)',
          muted: 'hsl(var(--color-primary-muted) / <alpha-value>)',
        },
        secondary: {
          DEFAULT: 'hsl(var(--color-secondary) / <alpha-value>)',
          foreground: 'hsl(var(--color-secondary-foreground) / <alpha-value>)',
          muted: 'hsl(var(--color-secondary-muted) / <alpha-value>)',
        },
        neutral: {
          DEFAULT: 'hsl(var(--color-neutral) / <alpha-value>)',
          foreground: 'hsl(var(--color-neutral-foreground) / <alpha-value>)',
          muted: 'hsl(var(--color-neutral-muted) / <alpha-value>)',
        },
        canvas: 'hsl(var(--color-canvas) / <alpha-value>)',
        surface: 'hsl(var(--color-surface) / <alpha-value>)',
        border: 'hsl(var(--color-border) / <alpha-value>)',
        foreground: 'hsl(var(--color-text) / <alpha-value>)',
        'muted-foreground': 'hsl(var(--color-muted-text) / <alpha-value>)',
        // #1531 — Status colors are driven by CSS custom properties so light,
        // dark and high-contrast themes expose the same semantic states with
        // WCAG AA (>= 4.5:1) contrast. Never render these as the sole signal:
        // always pair them with a shape/icon and a text label (see `status`).
        success: {
          DEFAULT: 'hsl(var(--color-success) / <alpha-value>)',
          foreground: 'hsl(var(--color-success-foreground) / <alpha-value>)',
          muted: 'hsl(var(--color-success-muted) / <alpha-value>)',
          border: 'hsl(var(--color-success-border) / <alpha-value>)',
        },
        warning: {
          DEFAULT: 'hsl(var(--color-warning) / <alpha-value>)',
          foreground: 'hsl(var(--color-warning-foreground) / <alpha-value>)',
          muted: 'hsl(var(--color-warning-muted) / <alpha-value>)',
          border: 'hsl(var(--color-warning-border) / <alpha-value>)',
        },
        danger: {
          DEFAULT: 'hsl(var(--color-danger) / <alpha-value>)',
          foreground: 'hsl(var(--color-danger-foreground) / <alpha-value>)',
          muted: 'hsl(var(--color-danger-muted) / <alpha-value>)',
          border: 'hsl(var(--color-danger-border) / <alpha-value>)',
        },
        info: {
          DEFAULT: 'hsl(var(--color-info) / <alpha-value>)',
          foreground: 'hsl(var(--color-info-foreground) / <alpha-value>)',
          muted: 'hsl(var(--color-info-muted) / <alpha-value>)',
          border: 'hsl(var(--color-info-border) / <alpha-value>)',
        },
        // Neutral is a first-class status (e.g. "unknown" / "pending") so every
        // state has an equivalent token across themes.
        neutral: {
          DEFAULT: 'hsl(var(--color-neutral) / <alpha-value>)',
          foreground: 'hsl(var(--color-neutral-foreground) / <alpha-value>)',
          muted: 'hsl(var(--color-neutral-muted) / <alpha-value>)',
          border: 'hsl(var(--color-neutral-border) / <alpha-value>)',
        },
        // Semantic status aliases: identical state names in light, dark and
        // high-contrast themes, resolved through the CSS variables above.
        status: {
          success: 'hsl(var(--color-success) / <alpha-value>)',
          'success-foreground': 'hsl(var(--color-success-foreground) / <alpha-value>)',
          'success-muted': 'hsl(var(--color-success-muted) / <alpha-value>)',
          warning: 'hsl(var(--color-warning) / <alpha-value>)',
          'warning-foreground': 'hsl(var(--color-warning-foreground) / <alpha-value>)',
          'warning-muted': 'hsl(var(--color-warning-muted) / <alpha-value>)',
          danger: 'hsl(var(--color-danger) / <alpha-value>)',
          'danger-foreground': 'hsl(var(--color-danger-foreground) / <alpha-value>)',
          'danger-muted': 'hsl(var(--color-danger-muted) / <alpha-value>)',
          info: 'hsl(var(--color-info) / <alpha-value>)',
          'info-foreground': 'hsl(var(--color-info-foreground) / <alpha-value>)',
          'info-muted': 'hsl(var(--color-info-muted) / <alpha-value>)',
          neutral: 'hsl(var(--color-neutral) / <alpha-value>)',
          'neutral-foreground': 'hsl(var(--color-neutral-foreground) / <alpha-value>)',
          'neutral-muted': 'hsl(var(--color-neutral-muted) / <alpha-value>)',
        },
        brand: {
          50:  '#f0fdf4',
          100: '#dcfce7',
          200: '#bbf7d0',
          300: '#86efac',
          400: '#4ade80',
          500: '#22c55e',
          600: '#16a34a',
          700: '#15803d',
          800: '#166534',
          900: '#14532d',
          950: '#052e16',
        },
      },
      boxShadow: {
        'card':    '0 1px 3px 0 rgb(0 0 0 / 0.06), 0 1px 2px -1px rgb(0 0 0 / 0.04)',
        'card-md': '0 4px 12px 0 rgb(0 0 0 / 0.08), 0 2px 4px -1px rgb(0 0 0 / 0.04)',
        'card-lg': '0 10px 30px 0 rgb(0 0 0 / 0.10), 0 4px 8px -2px rgb(0 0 0 / 0.06)',
        'glow':    '0 0 0 3px rgb(22 163 74 / 0.15)',
        'glow-lg': '0 0 40px rgb(22 163 74 / 0.12)',
      },
      backgroundImage: {
        'hero-gradient':    'linear-gradient(135deg, hsl(var(--color-primary-muted)) 0%, hsl(var(--color-surface)) 45%, hsl(var(--color-secondary-muted)) 100%)',
        'brand-gradient':   'linear-gradient(135deg, hsl(var(--color-primary)) 0%, hsl(var(--color-secondary)) 100%)',
        'dark-gradient':    'linear-gradient(135deg, #0f172a 0%, #1e293b 100%)',
        'card-gradient':    'linear-gradient(135deg, #ffffff 0%, #f8fafc 100%)',
        'shimmer-gradient': 'linear-gradient(90deg, #f1f5f9 25%, #e2e8f0 50%, #f1f5f9 75%)',
      },
      animation: {
        'fade-in':    'fadeIn 0.4s ease forwards',
        'slide-up':   'slideUp 0.4s ease forwards',
        'slide-down': 'slideDown 0.3s ease forwards',
        'slide-in-r': 'slideInRight 0.3s ease forwards',
        'slide-out-r':'slideOutRight 0.3s ease forwards',
        'pulse-slow': 'pulse 3s cubic-bezier(0.4, 0, 0.6, 1) infinite',
        'shimmer':    'shimmer 1.8s ease-in-out infinite',
        'bounce-sm':  'bounceSm 1s ease infinite',
      },
      keyframes: {
        fadeIn:       { from: { opacity: '0' },                          to: { opacity: '1' } },
        slideUp:      { from: { opacity: '0', transform: 'translateY(12px)' }, to: { opacity: '1', transform: 'translateY(0)' } },
        slideDown:    { from: { opacity: '0', transform: 'translateY(-100%)' }, to: { opacity: '1', transform: 'translateY(0)' } },
        slideInRight: { from: { opacity: '0', transform: 'translateX(100%)' }, to: { opacity: '1', transform: 'translateX(0)' } },
        slideOutRight:{ from: { opacity: '1', transform: 'translateX(0)' },    to: { opacity: '0', transform: 'translateX(100%)' } },
        shimmer:      { '0%': { backgroundPosition: '-200% 0' }, '100%': { backgroundPosition: '200% 0' } },
        bounceSm:     { '0%,100%': { transform: 'translateY(0)' }, '50%': { transform: 'translateY(-4px)' } },
      },
      borderRadius: {
        '2xl': '1rem',
        '3xl': '1.5rem',
        '4xl': '2rem',
      },
      // #1531 — Non-color status affordances. Status indicators must pair a
      // color with a shape and a text label so meaning never relies on color
      // alone (WCAG 1.4.1). These tokens keep the shape vocabulary consistent
      // across light, dark and high-contrast themes.
      ringWidth: {
        status: '2px',
      },
      ringOffsetWidth: {
        status: '2px',
      },
      outlineWidth: {
        status: '2px',
      },
      spacing: {
        'status-dot': '0.625rem',
        'status-icon': '1rem',
      },
      // Minimum hit area for status badges so labels stay legible at 200% zoom.
      minHeight: {
        status: '1.5rem',
      },
      minWidth: {
        status: '1.5rem',
      },
    },
  },
  plugins: [],
};

export default config;
