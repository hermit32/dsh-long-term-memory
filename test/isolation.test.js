import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { isWorkspacePath, isWorkspaceAgent, normalizeConfig } from '../lib/config.js';

const native = value => process.platform === 'win32' ? value : value.slice(2).replaceAll('\\', '/');

test('只匹配私人工作区根目录及其子目录', () => {
  const root = native('C:\\memory-workspace');
  assert.equal(isWorkspacePath(native('C:\\memory-workspace'), root), true);
  assert.equal(isWorkspacePath(native('C:\\memory-workspace\\'), root), true);
  assert.equal(isWorkspacePath(native('C:\\memory-workspace\\sub\\dir'), root), true);
  assert.equal(isWorkspacePath(native('c:\\memory-workspace\\SUB'), root), true);
  assert.equal(isWorkspacePath(native('C:\\memory-workspace2'), root), false);
  assert.equal(isWorkspacePath(native('C:\\memory-workspace备份'), root), false);
  assert.equal(isWorkspacePath(native('C:\\other-workspace'), root), false);
  assert.equal(isWorkspacePath(native('C:\\Users\\Example'), root), false);
  assert.equal(isWorkspacePath(undefined, root), false);
});

test('伪造相似路径不能绕过隔离', () => {
  const root = native('C:\\memory-workspace');
  assert.equal(isWorkspacePath(native('C:\\memory-workspace\\..\\其他'), root), false);
  assert.equal(isWorkspacePath(native('C:\\memory-workspace\\sub\\..\\..\\其他'), root), false);
  assert.equal(isWorkspacePath(native('C:\\memory-workspace\\..\\memory-workspace2'), root), false);
});

test('isWorkspaceAgent 读取会话 cwd', () => {
  const agent = { session: { header: { cwd: native('C:\\memory-workspace\\src') } } };
  assert.equal(isWorkspaceAgent(agent, native('C:\\memory-workspace')), true);
  assert.equal(isWorkspaceAgent({ session: { header: { cwd: native('C:\\elsewhere') } } }, native('C:\\memory-workspace')), false);
  assert.equal(isWorkspaceAgent(undefined, native('C:\\memory-workspace')), false);
});

test('配置校验要求绝对路径', () => {
  assert.throws(() => normalizeConfig({
    privateWorkspace: 'relative/path',
    memoryDir: native('C:/memory-workspace/.dsh/memories-feiyu'),
  }), /绝对路径/);
  assert.throws(() => normalizeConfig({
    privateWorkspace: native('C:/memory-workspace'),
    memoryDir: 'relative/path',
  }), /绝对路径/);
});
