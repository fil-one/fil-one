import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';

import { ListingPager } from './ListingPager';

function renderPager(total?: number) {
  render(
    <ListingPager
      rangeStart={26}
      rangeEnd={50}
      total={total}
      hasPrevious
      hasNext
      onPrevious={() => {}}
      onNext={() => {}}
      label="any pages"
    />,
  );
  return screen.getByTestId('listing-pager-range');
}

describe('ListingPager', () => {
  it('names the total after the range when the caller knows it', () => {
    expect(renderPager(1200)).toHaveTextContent('Showing 26–50 of 1,200');
  });

  it('gives the range alone when the total is unknown', () => {
    expect(renderPager()).toHaveTextContent(/^Showing 26–50$/);
  });
});
