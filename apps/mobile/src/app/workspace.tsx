import { useLocalSearchParams } from 'expo-router';

import { TaskFlow } from '@/components/TaskFlow';
import { TaskQueue } from '@/components/TaskQueue';
import { openFlow } from '@/components/WorkspaceNode';

export default function WorkspaceScreen() {
  const { task } = useLocalSearchParams<{ task?: string }>();
  return task ? <TaskFlow key={task} id={task} onSelect={openFlow} /> : <TaskQueue workspace />;
}
