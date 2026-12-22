import React from 'react';
import { render, screen } from '@testing-library/react';
import { describe, it, expect } from 'vitest';
import StatusBadge, {
  STATUS_CONFIG,
  type StatusType,
  type ThemeMode,
} from '../StatusBadge';

/**
 * Helper: parse a hex color (#rgb or #rrggbb) into [r, g, b] in 0-255.
 */
function parseHex(hex: string): [number, number, number] {
  const clean = hex.replace('#', '').trim();
  if (clean.length === 3) {
    return [
      parseInt(clean[0] + clean[0], 16),
      parseInt(clean[1] + clean[1], 16),
      parseInt(clean[2] + clean[2], 16),
    ];
  }
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ];
}

/**
 * Relative luminance per WCAG 2.1.
 */
function relativeLuminance(hex: string): number {
  const [r, g, b] = parseHex(hex).map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/**
 * WCAG contrast ratio between two hex colors.
 */
function contrastRatio(foreground: string, background: string): number {
  const l1 = relativeLuminance(foreground);
  const l2 = relativeLuminance(background);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

const ALL_STATUSES: StatusType[] = [
  'success',
  'error',
  'warning',
  'info',
  'pending',
  'neutral',
];

const ALL_THEMES: ThemeMode[] = ['light', 'dark', 'high-contrast'];

describe('StatusBadge', () => {
  describe.each(ALL_THEMES)('theme: %s', (theme) => {
    describe.each(ALL_STATUSES)('status: %s', (status) => {
      it('renders an accessible status indicator with icon and text label', () => {
        render(<StatusBadge status={status} theme={theme} />);

        const badge = screen.getByTestId(`status-badge-${status}`);
        expect(badge).toBeInTheDocument();

        // Text label must be present (not color alone).
        const label = screen.getByTestId(`status-badge-${status}-label`);
        expect(label).toBeInTheDocument();
        expect(label.textContent?.trim().length).toBeGreaterThan(0);

        // Icon must be present (shape cue, not color alone).
        const icon = screen.getByTestId(`status-badge-${status}-icon`);
        expect(icon).toBeInTheDocument();
        expect(icon).toHaveAttribute('aria-hidden', 'true');

        // Accessible name communicates meaning to assistive tech.
        expect(badge).toHaveAttribute('role', 'status');
        expect(badge).toHaveAccessibleName();
      });

      it('applies theme-specific styling attributes', () => {
        render(<StatusBadge status={status} theme={theme} />);
        const badge = screen.getByTestId(`status-badge-${status}`);
        expect(badge).toHaveAttribute('data-theme', theme);
        expect(badge).toHaveAttribute('data-status', status);
      });

      it('meets WCAG contrast requirements for foreground/background', () => {
        render(<StatusBadge status={status} theme={theme} />);
        const badge = screen.getByTestId(`status-badge-${status}`);

        const config = STATUS_CONFIG[theme][status];
        expect(config).toBeDefined();

        const ratio = contrastRatio(config.foreground, config.background);

        // High-contrast mode should exceed AAA (7:1); others at least AA (4.5:1).
        const minimum = theme === 'high-contrast' ? 7 : 4.5;
        expect(ratio).toBeGreaterThanOrEqual(minimum);
      });
    });
  });

  describe('semantic equivalence across themes', () => {
    it.each(ALL_STATUSES)(
      'status "%s" exposes the same semantic state in light, dark, and high-contrast themes',
      (status) => {
        const semanticStates = ALL_THEMES.map((theme) => {
          const { unmount } = render(
            <StatusBadge status={status} theme={theme} />
          );
          const badge = screen.getByTestId(`status-badge-${status}`);
          const semantic = badge.getAttribute('data-semantic-state');
          const label = screen
            .getByTestId(`status-badge-${status}-label`)
            .textContent?.trim();
          const iconName = screen
            .getByTestId(`status-badge-${status}-icon`)
            .getAttribute('data-icon');
          unmount();
          return { semantic, label, iconName };
        });

        // Semantic state, label text, and icon shape must be identical across themes.
        const [first, ...rest] = semanticStates;
        expect(first.semantic).toBeTruthy();
        expect(first.label).toBeTruthy();
        expect(first.iconName).toBeTruthy();
        for (const state of rest) {
          expect(state.semantic).toBe(first.semantic);
          expect(state.label).toBe(first.label);
          expect(state.iconName).toBe(first.iconName);
        }
      }
    );

    it('defines a config entry for every status in every theme', () => {
      for (const theme of ALL_THEMES) {
        for (const status of ALL_STATUSES) {
          const config = STATUS_CONFIG[theme][status];
          expect(config, `${theme}/${status}`).toBeDefined();
          expect(config.foreground).toMatch(/^#[0-9a-fA-F]{3,6}$/);
          expect(config.background).toMatch(/^#[0-9a-fA-F]{3,6}$/);
          expect(config.label.length).toBeGreaterThan(0);
          expect(config.icon).toBeTruthy();
        }
      }
    });
  });

  describe('high-contrast mode specifics', () => {
    it.each(ALL_STATUSES)(
      'status "%s" uses a visible border in high-contrast mode',
      (status) => {
        render(<StatusBadge status={status} theme="high-contrast" />);
        const badge = screen.getByTestId(`status-badge-${status}`);
        expect(badge).toHaveAttribute('data-high-contrast', 'true');
        const config = STATUS_CONFIG['high-contrast'][status];
        expect(config.border).toBeTruthy();
        const borderRatio = contrastRatio(config.border, config.background);
        expect(borderRatio).toBeGreaterThanOrEqual(3);
      }
    );
  });

  describe('default behavior', () => {
    it('defaults to the light theme when no theme prop is provided', () => {
      render(<StatusBadge status="success" />);
      const badge = screen.getByTestId('status-badge-success');
      expect(badge).toHaveAttribute('data-theme', 'light');
    });

    it('renders a custom label override while preserving the icon', () => {
      render(
        <StatusBadge status="warning" theme="dark" label="Action required" />
      );
      expect(screen.getByText('Action required')).toBeInTheDocument();
      expect(
        screen.getByTestId('status-badge-warning-icon')
      ).toBeInTheDocument();
    });
  });
});