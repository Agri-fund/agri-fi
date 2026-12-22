'use client';

import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MilestoneTimeline } from './MilestoneTimeline';

vi.mock('date-fns', () => ({
  format: (date: Date) => date.toISOString(),
}));

describe('MilestoneTimeline', () => {
  it('renders the empty state when there are no milestones', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    render(<MilestoneTimeline events={[]} />);

    expect(
      screen.getByText('No shipment milestones recorded yet')
    ).toBeInTheDocument();
    expect(consoleError).not.toHaveBeenCalled();

    consoleError.mockRestore();
  });

  it('renders the empty state when events is undefined', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    render(<MilestoneTimeline />);

    expect(
      screen.getByText('No shipment milestones recorded yet')
    ).toBeInTheDocument();
    expect(consoleError).not.toHaveBeenCalled();

    consoleError.mockRestore();
  });

  it('renders the loading spinner when loading is true', () => {
    const { container } = render(<MilestoneTimeline events={[]} loading />);

    expect(container.querySelector('.animate-spin')).not.toBeNull();
    expect(
      screen.queryByText('No shipment milestones recorded yet')
    ).not.toBeInTheDocument();
  });

  it('renders recorded milestones alongside pending ones', () => {
    render(
      <MilestoneTimeline
        events={[
          {
            id: '1',
            milestone: 'farm',
            recordedAt: '2024-01-01T00:00:00.000Z',
            recordedBy: 'Alice',
            status: 'completed',
            verifications: 2,
            comments: 1,
          },
        ]}
      />
    );

    expect(screen.getByText('farm')).toBeInTheDocument();
    expect(screen.getByText('Recorded by Alice')).toBeInTheDocument();
    expect(screen.getByText('2')).toBeInTheDocument();
    expect(screen.getByText('Verifications')).toBeInTheDocument();
    expect(screen.getAllByText('Pending').length).toBeGreaterThan(0);
  });
});
import { format } from 'date-fns';

interface TimelineEvent {
  id: string;
  milestone: string;
  recordedAt: string;
  recordedBy: string;
  status: 'completed' | 'pending';
  verifications?: number;
  comments?: number;
}

interface MilestoneTimelineProps {
  events?: TimelineEvent[];
  loading?: boolean;
}

export const MilestoneTimeline: React.FC<MilestoneTimelineProps> = ({
  events,
  loading = false,
}) => {
  if (loading) {
    return (
      <div className="flex items-center justify-center py-8">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-brand-600" />
      </div>
    );
  }

  if (!events || events.length === 0) {
    return (
      <div
        className="milestone-timeline-empty flex flex-col items-center justify-center py-12 text-center"
        role="status"
      >
        <svg
          className="h-12 w-12 text-gray-300"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth={1.5}
          aria-hidden="true"
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"
          />
        </svg>
        <p className="mt-4 text-sm text-gray-500">
          No shipment milestones recorded yet
        </p>
      </div>
    );
  }

  const milestoneOrder = ['farm', 'warehouse', 'port', 'importer'];
=======

  return (
    <div className="milestone-timeline">
      <div className="relative">
        {/* Vertical line */}
        <div className="absolute left-8 top-0 bottom-0 w-0.5 bg-gray-200" />

        {/* Timeline events */}
        <div className="space-y-6">
          {milestoneOrder.map((milestone, index) => {
            const event = events.find((e) => e?.milestone === milestone);

            return (
              <div key={milestone} className="relative pl-24">
                {/* Timeline dot */}
                <div
                  className={`absolute left-0 w-16 h-16 rounded-full flex items-center justify-center -top-2 ${
                    event
                      ? 'bg-green-100 text-green-600 border-4 border-white'
                      : 'bg-gray-100 text-gray-400 border-4 border-white'
                  }`}
                >
                  <span className="text-lg font-bold">{index + 1}</span>
                </div>

                {/* Content card */}
                <div className="bg-white rounded-lg shadow-sm p-4 border border-gray-100">
                  <div className="flex items-start justify-between">
                    <div>
                      <h3 className="text-sm font-semibold text-gray-900 capitalize">
                        {milestone}
                      </h3>
                      {event ? (
                        <>
                          <p className="text-xs text-gray-500 mt-1">
                            {event.recordedAt
                              ? format(new Date(event.recordedAt), 'PPpp')
                              : 'Recorded'}
                          </p>
                          <p className="text-xs text-gray-400 mt-0.5">
                            Recorded by {event.recordedBy ?? 'Unknown'}
                          </p>
                        </>
                      ) : (
                        <p className="text-xs text-gray-400 mt-1">Pending</p>
                      )}
                    </div>

                    {event && (
                      <div className="flex gap-3">
                        {event.verifications !== undefined && (
                          <div className="text-right">
                            <p className="text-xs font-semibold text-gray-900">
                              {event.verifications}
                            </p>
                            <p className="text-xs text-gray-500">
                              {event.verifications === 1 ? 'Verification' : 'Verifications'}
                            </p>
                          </div>
                        )}
                        {event.comments !== undefined && (
                          <div className="text-right">
                            <p className="text-xs font-semibold text-gray-900">
                              {event.comments}
                            </p>
                            <p className="text-xs text-gray-500">
                              {event.comments === 1 ? 'Comment' : 'Comments'}
                            </p>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
};

export default MilestoneTimeline;
