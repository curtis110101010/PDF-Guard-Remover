import React, { useEffect, useMemo, useState } from "react";
import ReactDOM from "react-dom/client";
import {
  Alert,
  AppShell,
  Badge,
  Button,
  Container,
  Divider,
  Group,
  MantineProvider,
  Menu,
  PasswordInput,
  Progress,
  SegmentedControl,
  Stack,
  Table,
  Tabs,
  Text,
  TextInput,
  ThemeIcon,
  Title,
  Tooltip,
} from "@mantine/core";
import { Dropzone } from "@mantine/dropzone";
import {
  FileLock2,
  FileText,
  FolderOpen,
  KeyRound,
  MessageSquareOff,
  Play,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Info,
  Trash2,
  UnlockKeyhole,
  Wand2,
  DownloadCloud,
  ChevronDown,
} from "lucide-react";
import "@mantine/core/styles.css";
import "@mantine/dropzone/styles.css";
import "./styles.css";
import { manualUpdateLinks } from "./update-links";

const modes = [
  {
    value: "unlock",
    label: "去编辑锁",
    title: "批量去除 PDF 编辑限制",
    description: "重新写出可编辑副本。若文件有打开密码，请填写源文件密码。",
    icon: UnlockKeyhole,
  },
  {
    value: "watermark",
    label: "去水印",
    title: "批量清理文本/注释水印",
    description: "优先清理软水印/分层浮水印，并辅助清理文本水印和注释水印。",
    icon: Wand2,
  },
  {
    value: "annotations",
    label: "清理注释",
    title: "批量清理 PDF 注释批注",
    description: "删除高亮、文本批注、图章、绘图、形状等 PDF Annotation 对象。",
    icon: MessageSquareOff,
  },
] as const;

const pdfTool =
  window.pdfTool ??
  ({
    selectPdfs: async () => [],
    selectFolder: async () => "",
    openPath: async () => undefined,
    openExternal: async () => ({ ok: false }),
    openLog: async () => "",
    getLogPath: async () => "",
    getAppInfo: async () => ({ name: "PDF Guard Remover", version: "" }),
    process: async () => ({ ok: true, items: [] }),
    checkForUpdates: async () => ({ ok: false }),
    downloadUpdate: async () => ({ ok: false }),
    installUpdate: async () => undefined,
    onUpdateStatus: () => () => undefined,
    onFilesDropped: () => () => undefined,
  } satisfies Window["pdfTool"]);

function fileName(filePath: string) {
  return filePath.split(/[\\/]/).pop() || filePath;
}

function App() {
  const [mode, setMode] = useState<ProcessMode>("unlock");
  const [files, setFiles] = useState<string[]>([]);
  const [outputDir, setOutputDir] = useState("");
  const [sourcePassword, setSourcePassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState<PdfProcessItem[]>([]);
  const [error, setError] = useState("");
  const [updateStatus, setUpdateStatus] = useState<UpdateStatusPayload | null>(null);
  const [appInfo, setAppInfo] = useState<{ name: string; version: string }>({ name: "PDF Guard Remover", version: "" });

  const activeMode = useMemo(() => modes.find((item) => item.value === mode)!, [mode]);
  const successCount = results.filter((item) => item.ok).length;
  const failedCount = results.filter((item) => !item.ok).length;
  const canRun = files.length > 0 && outputDir.length > 0;

  useEffect(() => pdfTool.onUpdateStatus(setUpdateStatus), []);
  useEffect(() => pdfTool.onFilesDropped(addFiles), []);
  useEffect(() => {
    pdfTool.getAppInfo().then(setAppInfo).catch(() => undefined);
  }, []);

  const updateText = useMemo(() => {
    if (!updateStatus) return "检查更新";
    if (updateStatus.status === "checking") return "检查中";
    if (updateStatus.status === "available") return `发现 ${updateStatus.info?.version || "新版本"}`;
    if (updateStatus.status === "downloading") return `下载中 ${Math.round(updateStatus.progress?.percent || 0)}%`;
    if (updateStatus.status === "downloaded") return "重启安装";
    if (updateStatus.status === "not-available") return "已是最新版";
    return "更新失败";
  }, [updateStatus]);

  const handleUpdate = async () => {
    if (updateStatus?.status === "available") {
      await pdfTool.downloadUpdate();
      return;
    }
    if (updateStatus?.status === "downloaded") {
      await pdfTool.installUpdate();
      return;
    }
    await pdfTool.checkForUpdates();
  };

  const openManualUpdateLink = async (url: string) => {
    if (!url) {
      setUpdateStatus({ status: "error", message: "网盘下载链接稍后提供" });
      return;
    }
    await pdfTool.openExternal(url);
  };

  const addFiles = (paths: string[]) => {
    setFiles((current) => Array.from(new Set([...current, ...paths.filter((item) => item.toLowerCase().endsWith(".pdf"))])));
  };

  const selectPdfs = async () => {
    const selected = await pdfTool.selectPdfs();
    addFiles(selected);
  };

  const selectOutput = async () => {
    const selected = await pdfTool.selectFolder();
    if (selected) setOutputDir(selected);
  };

  const clearTasks = () => {
    setFiles([]);
    setResults([]);
    setError("");
  };

  const run = async () => {
    if (!canRun || busy) return;
    setBusy(true);
    setError("");
    setResults([]);

    const response = await pdfTool.process({
      mode,
      files,
      outputDir,
      options: {
        sourcePassword,
      },
    });

    if (!response.ok) setError(response.error || "处理失败");
    setResults(response.items || []);
    setBusy(false);
  };

  return (
    <MantineProvider defaultColorScheme="dark" theme={{ primaryColor: "teal", radius: { md: "8px", lg: "8px" } }}>
      <AppShell header={{ height: 64 }} padding="sm">
        <AppShell.Header className="app-header">
          <Group h="100%" px="lg" justify="space-between">
            <Group gap="sm">
              <ThemeIcon size={38} radius="md" variant="gradient" gradient={{ from: "teal", to: "cyan" }}>
                <FileLock2 size={22} />
              </ThemeIcon>
              <div>
                <Group gap={8} align="center">
                  <Title order={3}>{appInfo.name || "PDF Guard Remover"}</Title>
                  {appInfo.version && (
                    <Badge size="sm" variant="light" color="gray">
                      v{appInfo.version}
                    </Badge>
                  )}
                </Group>
                <Text size="sm" c="dimmed">
                  批处理、权限保护、水印清理
                </Text>
              </div>
            </Group>
            <Group gap="xs">
              <Button
                size="xs"
                variant="light"
                color={updateStatus?.status === "available" || updateStatus?.status === "downloaded" ? "cyan" : "gray"}
                leftSection={<RefreshCw size={14} />}
                onClick={handleUpdate}
                loading={updateStatus?.status === "checking" || updateStatus?.status === "downloading"}
                title={updateStatus?.status === "error" ? updateStatus.message : undefined}
              >
                {updateText}
              </Button>
              <Menu shadow="md" width={150} position="bottom-end">
                <Menu.Target>
                  <Button
                    size="xs"
                    variant="subtle"
                    color="gray"
                    leftSection={<DownloadCloud size={14} />}
                    rightSection={<ChevronDown size={13} />}
                  >
                    网盘下载
                  </Button>
                </Menu.Target>
                <Menu.Dropdown>
                  {manualUpdateLinks.map((link) => (
                    <Menu.Item key={link.id} leftSection={<DownloadCloud size={14} />} onClick={() => openManualUpdateLink(link.url)}>
                      {link.label}
                    </Menu.Item>
                  ))}
                </Menu.Dropdown>
              </Menu>
              <Button size="xs" variant="subtle" color="gray" leftSection={<FileText size={14} />} onClick={() => pdfTool.openLog()}>
                打开日志
              </Button>
              <Badge variant="light" color="teal" leftSection={<ShieldCheck size={14} />}>
                本地处理
              </Badge>
            </Group>
          </Group>
        </AppShell.Header>

        <AppShell.Main>
          <Container size="xl" py="md">
            <div className="workspace">
              <section className="control-panel">
                <Stack gap="md">
                  <Group justify="space-between" align="flex-start">
                    <div>
                      <Title order={3}>{activeMode.title}</Title>
                      <Text c="dimmed" mt={4}>
                        {activeMode.description}
                      </Text>
                    </div>
                    <ThemeIcon size={42} radius="md" variant="light" color="teal">
                      <activeMode.icon size={24} />
                    </ThemeIcon>
                  </Group>

                  <Tabs value={mode} onChange={(value) => setMode(value as ProcessMode)}>
                    <Tabs.List grow>
                      {modes.map((item) => (
                        <Tabs.Tab key={item.value} value={item.value} leftSection={<item.icon size={16} />}>
                          {item.label}
                        </Tabs.Tab>
                      ))}
                    </Tabs.List>
                  </Tabs>

                  <Dropzone
                    className="dropzone"
                    accept={["application/pdf"]}
                    multiple
                    onDrop={() => undefined}
                  >
                    <Stack align="center" gap={6}>
                      <ThemeIcon size={44} radius="md" variant="light" color="cyan">
                        <FileText size={24} />
                      </ThemeIcon>
                      <Text fw={600}>拖入 PDF 文件到这里</Text>
                      <Text size="xs" c="dimmed">
                        也可以点击下方按钮批量选择
                      </Text>
                      <Button leftSection={<FolderOpen size={16} />} variant="light" onClick={selectPdfs}>
                        选择 PDF
                      </Button>
                    </Stack>
                  </Dropzone>

                  <Group grow>
                    <TextInput label="已选择文件" value={`${files.length} 个 PDF`} readOnly />
                    <TextInput
                      label="输出目录"
                      value={outputDir}
                      placeholder="请选择输出目录"
                      readOnly
                      rightSection={
                        <Tooltip label="选择输出目录">
                          <Button size="compact-sm" variant="subtle" onClick={selectOutput}>
                            <FolderOpen size={16} />
                          </Button>
                        </Tooltip>
                      }
                    />
                  </Group>

                  <Divider />

                  <Stack gap="sm">
                    <PasswordInput
                      label="源文件打开密码"
                      description="仅当原 PDF 需要打开密码时填写"
                      value={sourcePassword}
                      onChange={(event) => setSourcePassword(event.currentTarget.value)}
                      leftSection={<KeyRound size={16} />}
                    />

                  </Stack>

                  <Group justify="space-between">
                    <Button
                      variant="subtle"
                      color="red"
                      leftSection={<Trash2 size={16} />}
                      onClick={clearTasks}
                      disabled={!files.length || busy}
                    >
                      清空列表
                    </Button>
                    <Button leftSection={<Play size={17} />} onClick={run} disabled={!canRun} loading={busy}>
                      开始处理
                    </Button>
                  </Group>
                </Stack>
              </section>

              <section className="list-panel">
                <Stack gap="sm" className="task-stack">
                  <Group justify="space-between">
                    <div>
                      <Title order={3}>任务列表</Title>
                      <Text size="sm" c="dimmed">
                        所有输出都会写入新文件，源文件不被覆盖
                      </Text>
                    </div>
                    <Group gap="xs">
                      <Badge color="teal" variant="light">
                        成功 {successCount}
                      </Badge>
                      <Badge color={failedCount ? "red" : "gray"} variant="light">
                        失败 {failedCount}
                      </Badge>
                      <Button
                        size="compact-sm"
                        variant="subtle"
                        color="red"
                        leftSection={<Trash2 size={14} />}
                        onClick={clearTasks}
                        disabled={!files.length || busy}
                      >
                        清理任务列表
                      </Button>
                    </Group>
                  </Group>

                  {busy && <Progress value={45} striped animated color="teal" />}
                  {error && (
                    <Alert color="red" title="处理失败">
                      {error}
                    </Alert>
                  )}
                  {mode === "annotations" && (
                    <Alert color="cyan" variant="light" icon={<MessageSquareOff size={18} />}>
                      此模式会删除 PDF 注释层对象，不会主动擦除正文内容或页面图像。
                    </Alert>
                  )}
                  {mode === "watermark" && (
                    <Alert color="yellow" variant="light" icon={<Sparkles size={18} />}>
                      自动清理分层浮水印和水印注释。不会按正文文本搜索删除内容，避免误伤原文档。
                    </Alert>
                  )}

                  <div className="table-wrap">
                    <Table highlightOnHover verticalSpacing="sm">
                      <Table.Thead>
                        <Table.Tr>
                          <Table.Th>文件</Table.Th>
                          <Table.Th>状态</Table.Th>
                          <Table.Th>输出</Table.Th>
                        </Table.Tr>
                      </Table.Thead>
                      <Table.Tbody>
                        {files.length === 0 && (
                          <Table.Tr>
                            <Table.Td colSpan={3}>
                              <Text c="dimmed" ta="center" py="xl">
                                还没有选择 PDF 文件
                              </Text>
                            </Table.Td>
                          </Table.Tr>
                        )}
                        {files.map((file) => {
                          const result = results.find((item) => item.file === file);
                          return (
                            <Table.Tr key={file}>
                              <Table.Td>
                                <Text fw={600}>{fileName(file)}</Text>
                                <Text size="xs" c="dimmed" className="path-text">
                                  {file}
                                </Text>
                              </Table.Td>
                              <Table.Td>
                                {result ? (
                                  <Badge color={result.ok ? "teal" : "red"} variant="light">
                                    {result.message}
                                  </Badge>
                                ) : (
                                  <Badge color="gray" variant="light">
                                    待处理
                                  </Badge>
                                )}
                              </Table.Td>
                              <Table.Td>
                                {result?.ok ? (
                                  <Button size="compact-sm" variant="subtle" onClick={() => pdfTool.openPath(result.output)}>
                                    打开文件
                                  </Button>
                                ) : (
                                  <Text size="sm" c={result ? "red" : "dimmed"}>
                                    {result?.message || "-"}
                                  </Text>
                                )}
                              </Table.Td>
                            </Table.Tr>
                          );
                        })}
                      </Table.Tbody>
                    </Table>
                  </div>

                  <div className="info-panel">
                    <Group justify="space-between" align="center">
                      <Group gap="xs">
                        <ThemeIcon size={30} radius="md" variant="light" color="teal">
                          <Info size={17} />
                        </ThemeIcon>
                        <div>
                          <Text fw={700}>版权信息</Text>
                          <Text size="sm" c="dimmed">
                            淘宝@PDF编辑软件服务、闲鱼@巴黎宁静的贝尔
                          </Text>
                        </div>
                      </Group>
                    </Group>

                    <Divider my="sm" />

                    <Text fw={700} mb={6}>
                      使用说明
                    </Text>
                    <div className="usage-grid">
                      <Text size="sm">1. 选择功能后拖入 PDF，或点击“选择 PDF”批量导入。</Text>
                      <Text size="sm">2. 选择输出目录，原文件不会被覆盖。</Text>
                      <Text size="sm">3. 如果 PDF 有打开密码，请先填写“源文件打开密码”。</Text>
                      <Text size="sm">4. 点击“开始处理”，完成后可在任务列表中打开输出文件。</Text>
                    </div>
                  </div>
                </Stack>
              </section>
            </div>
          </Container>
        </AppShell.Main>
      </AppShell>
    </MantineProvider>
  );
}

ReactDOM.createRoot(document.getElementById("root")!).render(<App />);
