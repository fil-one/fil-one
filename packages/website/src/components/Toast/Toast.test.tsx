import { afterEach, describe, it, expect, vi } from 'vitest';
import { act, render, screen, fireEvent } from '@testing-library/react';
import { ToastProvider } from './ToastProvider';
import { useToast } from './useToast';

function TestComponent() {
  const { toast } = useToast();
  return <button onClick={() => toast.success('Success message')}>Show toast</button>;
}

function RichTestComponent() {
  const { toast } = useToast();
  return (
    <button
      onClick={() =>
        toast.error(
          <>
            Bucket is not empty — <a href="https://docs.fil.one">how to empty a bucket</a>
          </>,
        )
      }
    >
      Show rich toast
    </button>
  );
}

// The provider's default duration and the fade-out it plays before removal.
const DURATION_MS = 4000;
const EXIT_MS = 200;

function renderWithToast() {
  render(
    <ToastProvider>
      <TestComponent />
    </ToastProvider>,
  );
}

describe('Toast', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('shows a toast message', () => {
    render(
      <ToastProvider>
        <TestComponent />
      </ToastProvider>,
    );
    fireEvent.click(screen.getByText('Show toast'));
    expect(screen.getByText('Success message')).toBeInTheDocument();
  });

  it('fades out and then leaves after the close button is clicked', () => {
    vi.useFakeTimers();
    renderWithToast();
    fireEvent.click(screen.getByText('Show toast'));
    fireEvent.click(screen.getByLabelText('Dismiss notification'));

    expect(screen.getByTestId('toast')).toHaveClass('toast-item--leaving');
    act(() => {
      vi.advanceTimersByTime(EXIT_MS);
    });
    expect(screen.queryByText('Success message')).not.toBeInTheDocument();
  });

  it('dismisses itself once its duration and the fade-out have passed', () => {
    vi.useFakeTimers();
    renderWithToast();
    fireEvent.click(screen.getByText('Show toast'));

    act(() => {
      vi.advanceTimersByTime(DURATION_MS);
    });
    expect(screen.getByTestId('toast')).toHaveClass('toast-item--leaving');
    act(() => {
      vi.advanceTimersByTime(EXIT_MS);
    });
    expect(screen.queryByText('Success message')).not.toBeInTheDocument();
  });

  it('stays while the pointer is over it, however long that is', () => {
    vi.useFakeTimers();
    renderWithToast();
    fireEvent.click(screen.getByText('Show toast'));
    fireEvent.mouseEnter(screen.getByTestId('toast'));

    act(() => {
      vi.advanceTimersByTime(DURATION_MS * 3);
    });
    expect(screen.getByTestId('toast')).not.toHaveClass('toast-item--leaving');
  });

  it('stays while focus is inside it', () => {
    vi.useFakeTimers();
    renderWithToast();
    fireEvent.click(screen.getByText('Show toast'));
    fireEvent.focus(screen.getByLabelText('Dismiss notification'));

    act(() => {
      vi.advanceTimersByTime(DURATION_MS * 3);
    });
    expect(screen.getByTestId('toast')).not.toHaveClass('toast-item--leaving');
  });

  it('resumes with only the time it had left once the pointer moves away', () => {
    vi.useFakeTimers();
    renderWithToast();
    fireEvent.click(screen.getByText('Show toast'));
    act(() => {
      vi.advanceTimersByTime(DURATION_MS - 1000);
    });
    fireEvent.mouseEnter(screen.getByTestId('toast'));
    act(() => {
      vi.advanceTimersByTime(DURATION_MS);
    });
    fireEvent.mouseLeave(screen.getByTestId('toast'));

    act(() => {
      vi.advanceTimersByTime(999);
    });
    expect(screen.getByTestId('toast')).not.toHaveClass('toast-item--leaving');
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.getByTestId('toast')).toHaveClass('toast-item--leaving');
  });

  // Messages are ReactNode so an error can link to the docs that explain the fix.
  it('renders a message containing a link', () => {
    render(
      <ToastProvider>
        <RichTestComponent />
      </ToastProvider>,
    );
    fireEvent.click(screen.getByText('Show rich toast'));
    expect(screen.getByRole('link', { name: 'how to empty a bucket' })).toHaveAttribute(
      'href',
      'https://docs.fil.one',
    );
  });
});
