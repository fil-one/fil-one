import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { OrgRole } from '@filone/shared';

import { MembersTable } from './MembersTable.js';

/** A `matchMedia` that matches every query, so `BELOW_SM_QUERY` reports a phone. */
function stubPhoneViewport() {
  vi.stubGlobal('matchMedia', () => ({
    matches: true,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
}

describe('MembersTable at phone width', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('renders the one role picker in the member cell, under the name', () => {
    stubPhoneViewport();
    render(
      <MembersTable
        members={[{ userId: 'any-user', name: 'any-name', role: OrgRole.Member }]}
        mayChangeRole={() => true}
        mayManageTarget={() => true}
        onChangeRole={() => {}}
      />,
    );

    const memberCell = screen.getByText('any-name').closest('td');
    const pickerCells = screen
      .getAllByLabelText('Role for any-name')
      .map((picker) => picker.closest('td'));
    expect(pickerCells).toStrictEqual([memberCell]);
  });
});
