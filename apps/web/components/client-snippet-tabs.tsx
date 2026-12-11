'use client';

import { Tabs } from '@heroui/react';
import type { ReactNode } from 'react';

export interface SnippetTab {
  id: string;
  label: string;
  /** Pre-rendered content, so highlighting stays on the server. */
  panel: ReactNode;
}

/** Client tab shell. Use `ClientSnippets` unless you render your own panels. */
export function ClientSnippetTabs({ tabs }: { tabs: SnippetTab[] }) {
  return (
    <Tabs defaultSelectedKey={tabs[0]?.id}>
      <Tabs.ListContainer>
        <Tabs.List aria-label="MCP client">
          {tabs.map((tab) => (
            <Tabs.Tab key={tab.id} id={tab.id}>
              {tab.label}
              <Tabs.Indicator />
            </Tabs.Tab>
          ))}
        </Tabs.List>
      </Tabs.ListContainer>
      {tabs.map((tab) => (
        <Tabs.Panel key={tab.id} id={tab.id} className="pt-3">
          {tab.panel}
        </Tabs.Panel>
      ))}
    </Tabs>
  );
}
