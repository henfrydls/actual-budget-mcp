import type { Registrar } from '../../utils/registrar.js';
import { z } from 'zod';
import * as api from '@actual-app/api';
import { ensureConnection } from '../../connection.js';
import { resolveCategoryGroupId } from '../../utils/resolvers.js';
import { describeError } from '../../utils/errors.js';
import { syncNow } from '../../utils/sync-clock.js';
import { requireName } from '../../utils/names.js';

export function registerCreateCategory(server: Registrar): void {
  server.tool(
    'create_category',
    'Add a category to an existing group and return its id. A name already used in that group is refused. ' +
      'The same name in another group is allowed, and is then ambiguous without the id. For a new group, use create_category_group.',
    {
      name: z.string().describe('Name for the new category'),
      group: z.string().describe('Category group name or ID to add this category to'),
    },
    { title: 'Create category', readOnlyHint: false },
    async ({ name, group }) => {
      try {
        await ensureConnection();
        const wanted = requireName(name, 'category', 'Nothing was created.');
        const groupId = await resolveCategoryGroupId(group);
        const groups = await api.getCategoryGroups();
        const grp = groups.find((g) => g.id === groupId);

        const id = await api.createCategory({ name: wanted, group_id: groupId } as any);
        await syncNow();

        return {
          content: [{
            type: 'text',
            // The name as it was stored, which is not always the name that
            // was typed: the padding comes off (#245).
            text: `Category created:\n  Name: ${wanted}\n  Group: ${grp?.name || group}\n  ID: ${id}`,
          }],
        };
      } catch (error) {
        const message = describeError(error);
        return { content: [{ type: 'text', text: `Error: ${message}` }], isError: true };
      }
    },
  );
}
