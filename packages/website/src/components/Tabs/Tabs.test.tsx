import { afterEach, describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { Tabs, TabList, Tab, TabPanels, TabPanel } from '.';

describe('Tabs', () => {
  it('renders tabs and panels', () => {
    render(
      <Tabs>
        <TabList>
          <Tab>Tab 1</Tab>
          <Tab>Tab 2</Tab>
        </TabList>
        <TabPanels>
          <TabPanel>Panel 1</TabPanel>
          <TabPanel>Panel 2</TabPanel>
        </TabPanels>
      </Tabs>,
    );
    expect(screen.getByText('Tab 1')).toBeInTheDocument();
    expect(screen.getByText('Panel 1')).toBeInTheDocument();
  });

  it('switches panels when clicking tabs', () => {
    render(
      <Tabs>
        <TabList>
          <Tab>Tab 1</Tab>
          <Tab>Tab 2</Tab>
        </TabList>
        <TabPanels>
          <TabPanel>Panel 1</TabPanel>
          <TabPanel>Panel 2</TabPanel>
        </TabPanels>
      </Tabs>,
    );
    fireEvent.click(screen.getByText('Tab 2'));
    expect(screen.getByText('Panel 2')).toBeInTheDocument();
  });

  it('renders a count after the label, grouped, and omits it when absent', () => {
    render(
      <Tabs>
        <TabList>
          <Tab count={148213}>Objects</Tab>
          <Tab count={0}>Invitations</Tab>
          <Tab>Billing</Tab>
        </TabList>
        <TabPanels>
          <TabPanel>Panel 1</TabPanel>
          <TabPanel>Panel 2</TabPanel>
          <TabPanel>Panel 3</TabPanel>
        </TabPanels>
      </Tabs>,
    );
    const tabs = screen.getAllByRole('tab');
    expect(tabs[0]).toHaveTextContent('Objects148,213');
    expect(tabs[1]).toHaveTextContent('Invitations0');
    expect(tabs[2]).toHaveTextContent('Billing');
    expect(tabs[2].querySelector('.tab-count')).toBeNull();
  });

  describe('in a list that scrolls sideways', () => {
    afterEach(() => {
      // jsdom has no scrollIntoView, so each test adds a spy and this removes it.
      delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    });

    it.each([
      ['clicked', (tab: HTMLElement) => fireEvent.click(tab)],
      ['focused', (tab: HTMLElement) => fireEvent.focus(tab)],
    ])('scrolls a tab fully into view when it is %s', (_trigger, pick) => {
      const scrolled: Element[] = [];
      const scrollIntoView = vi.fn(function (this: Element) {
        scrolled.push(this);
      });
      Element.prototype.scrollIntoView = scrollIntoView;
      render(
        <Tabs>
          <TabList>
            <Tab>Tab 1</Tab>
            <Tab>Tab 2</Tab>
          </TabList>
          <TabPanels>
            <TabPanel>Panel 1</TabPanel>
            <TabPanel>Panel 2</TabPanel>
          </TabPanels>
        </Tabs>,
      );
      const tab = screen.getByRole('tab', { name: 'Tab 2' });

      pick(tab);

      expect(scrolled).toStrictEqual([tab]);
      expect(scrollIntoView).toHaveBeenCalledWith({ block: 'nearest', inline: 'nearest' });
    });
  });
});
