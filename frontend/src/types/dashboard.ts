// Dashboard widget types and interfaces

export type WidgetType = 
  | 'portfolio-value'
  | 'deal-performance'
  | 'market-trends'
  | 'notifications'
  | 'transaction-history'
  | 'investment-breakdown'
  | 'credit-score'
  | 'yield-tracker'
  | 'shipment-map'
  | 'portfolio-chart'
  | 'metrics-card'
  | 'orders';

export type UserRole = 'farmer' | 'investor' | 'trader';

export interface WidgetConfig {
  id: string;
  type: WidgetType;
  position: { x: number; y: number };
  size: { w: number; h: number };
  settings?: {
    timeRange?: '1D' | '7D' | '30D' | '90D' | '1Y' | 'ALL';
    dataSource?: string;
    filters?: Record<string, any>;
    refreshInterval?: number;
  };
}

export interface DashboardPreset {
  id: string;
  name: string;
  description?: string;
  widgets: WidgetConfig[];
  role?: UserRole;
  isDefault?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface DashboardState {
  id: string;
  userId: string;
  name: string;
  widgets: WidgetConfig[];
  layout?: 'grid' | 'flex';
  isShared?: boolean;
  sharedWith?: string[];
  presetId?: string;
  createdAt: string;
  updatedAt: string;
  lastUsedAt?: string;
}

export interface SharedDashboard {
  dashboardId: string;
  ownerId: string;
  ownerName: string;
  name: string;
  sharedAt: string;
  permissions: 'view' | 'edit';
}

export interface WidgetAnalytics {
  widgetId: string;
  widgetType: WidgetType;
  views: number;
  interactions: number;
  timeSpent: number; // in seconds
  lastViewed: string;
}

export interface DashboardAnalytics {
  dashboardId: string;
  totalViews: number;
  widgetAnalytics: WidgetAnalytics[];
  mostUsedWidget: WidgetType | null;
  averageSessionTime: number;
}

// Cooling-off period cancellation types (investor dashboard)
export type CoolingOffErrorCode = 'COOLING_OFF_EXPIRED';

export interface CoolingOffCancellationState {
  /** ISO timestamp when the cooling-off window closes */
  coolingOffExpiresAt: string | null;
  /** Whether the investment can currently be cancelled */
  cancellable: boolean;
  /** Amount that will be returned to the investor on cancellation */
  refundAmount: number;
  /** Currency of the refund amount */
  currency?: string;
  /** Whether the cooling-off window has already expired */
  coolingOffExpired?: boolean;
  /** Error code returned by the backend when cancellation is rejected */
  errorCode?: CoolingOffErrorCode | null;
  /** Human-readable error message for display */
  errorMessage?: string | null;
}

export interface CancelInvestmentResponse {
  success: boolean;
  refundAmount?: number;
  currency?: string;
  errorCode?: CoolingOffErrorCode;
  message?: string;
}
