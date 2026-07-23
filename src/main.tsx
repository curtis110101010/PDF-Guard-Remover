import React, { useEffect, useMemo, useState } from "react";
import ReactDOM from "react-dom/client";
import {
  Alert,
  AppShell,
  Badge,
  Button,
  Checkbox,
  Container,
  Divider,
  Group,
  MantineProvider,
  Menu,
  Modal,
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
  ShieldCheck,
  Sparkles,
  Info,
  Trash2,
  UnlockKeyhole,
  Wand2,
  DownloadCloud,
  ChevronDown,
  ImageOff,
  RefreshCw,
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
    description: "无损去除文档编辑修改、打印限制。若文件有打开密码，请填写源文件密码。",
    icon: UnlockKeyhole,
  },
  {
    value: "watermark",
    label: "去软水印",
    title: "批量清理软水印",
    description: "无损清理分层浮水印、结构化水印和疑似水印的注释对象，支持扫描全能王水印去除。",
    icon: Wand2,
  },
  {
    value: "hardWatermark",
    label: "去硬水印",
    title: "实验模式清理文字、图片硬水印",
    description: "有损擦除浅灰水印，可选清理彩色浅水印并生成图片版 PDF；当去软水印无法去除时使用。",
    icon: ImageOff,
  },
  {
    value: "annotations",
    label: "清理注释",
    title: "批量清理 PDF 注释和页眉页脚文字",
    description: "删除高亮、文本批注、图章、绘图、形状等 Annotation 对象，可选清理页面页眉页脚文字。",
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
    getUpdateMetadata: async () => ({ ok: false }),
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
  const [hardWatermarkPreset, setHardWatermarkPreset] = useState<HardWatermarkPreset>("standard");
  const [removeColoredWatermark, setRemoveColoredWatermark] = useState(false);
  const [clearHeaderText, setClearHeaderText] = useState(false);
  const [clearFooterText, setClearFooterText] = useState(false);
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState<PdfProcessItem[]>([]);
  const [error, setError] = useState("");
  const [changelogOpened, setChangelogOpened] = useState(false);
  const [appInfo, setAppInfo] = useState<{ name: string; version: string }>({ name: "PDF Guard Remover", version: "" });
  const [updateInfo, setUpdateInfo] = useState<UpdateMetadataResponse | null>(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updateCheckResult, setUpdateCheckResult] = useState<{ message: string; color: "teal" | "red" } | null>(null);

  const activeMode = useMemo(() => modes.find((item) => item.value === mode)!, [mode]);
  const successCount = results.filter((item) => item.ok).length;
  const failedCount = results.filter((item) => !item.ok).length;
  const canRun = files.length > 0 && outputDir.length > 0;

  useEffect(() => pdfTool.onFilesDropped(addFiles), []);
  useEffect(() => {
    pdfTool.getAppInfo().then(setAppInfo).catch(() => undefined);
  }, []);
  useEffect(() => {
    pdfTool.getUpdateMetadata().then((response) => {
      if (response.ok) setUpdateInfo(response);
    }).catch(() => undefined);
  }, []);

  const checkUpdateMetadata = async () => {
    if (checkingUpdate) return;
    setCheckingUpdate(true);
    const response: UpdateMetadataResponse = await pdfTool
      .getUpdateMetadata(true)
      .catch((): UpdateMetadataResponse => ({ ok: false, message: "暂时无法获取更新信息" }));
    if (response.ok) {
      setUpdateInfo(response);
      setUpdateCheckResult({
        color: "teal",
        message: response.updateAvailable ? `发现新版本 v${response.version}` : `已是最新版本 v${appInfo.version || response.version}`,
      });
      setChangelogOpened(true);
    } else {
      setUpdateCheckResult({ color: "red", message: response.message || "暂时无法获取更新信息" });
    }
    setCheckingUpdate(false);
  };

  const displayedChangelog = updateInfo?.releaseNotes?.length
    ? updateInfo.releaseNotes
    : [
      "去硬水印支持清理彩色浅水印。",
      "修复“选择 PDF”无法导入文件的问题。",
      "优化默认窗口大小和内容显示。",
    ];

  const openManualUpdateLink = async (url: string) => {
    if (!url) {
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
        hardWatermarkPreset,
        removeColoredWatermark,
        clearHeaderText,
        clearFooterText,
      },
    });

    if (!response.ok) setError(response.error || "处理失败");
    setResults(response.items || []);
    setBusy(false);
  };

  return (
    <MantineProvider defaultColorScheme="dark" theme={{ primaryColor: "teal", radius: { md: "8px", lg: "8px" } }}>
      <Modal opened={changelogOpened} onClose={() => setChangelogOpened(false)} title={`更新日志 v${updateInfo?.version || appInfo.version || "0.1.13"}`} centered>
        <Stack gap="xs">
          {displayedChangelog.map((item, index) => <Text key={`${index}-${item}`}>{index + 1}. {item}</Text>)}
          {updateInfo?.publishedAt && <Text size="xs" c="dimmed">发布时间：{updateInfo.publishedAt}</Text>}
        </Stack>
      </Modal>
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
                  批处理、去除权限保护、水印清理
                </Text>
              </div>
            </Group>
            <Group gap="xs">
              <Button
                size="xs"
                variant={updateInfo?.updateAvailable ? "light" : "subtle"}
                color={updateInfo?.updateAvailable ? "teal" : "gray"}
                leftSection={<RefreshCw size={14} />}
                onClick={() => void checkUpdateMetadata()}
                loading={checkingUpdate}
              >
                {updateInfo?.updateAvailable ? `发现 v${updateInfo.version}` : "检查更新"}
              </Button>
              {updateCheckResult && (
                <Badge size="sm" variant="light" color={updateCheckResult.color}>
                  {updateCheckResult.message}
                </Badge>
              )}
              <Menu shadow="md" width={150} position="bottom-end">
                <Menu.Target>
                  <Button
                    size="xs"
                    variant="subtle"
                    color="gray"
                    leftSection={<DownloadCloud size={14} />}
                    rightSection={<ChevronDown size={13} />}
                  >
                    网盘更新下载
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
              <Button size="xs" variant="subtle" color="gray" leftSection={<Info size={14} />} onClick={() => setChangelogOpened(true)}>
                更新日志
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
                  <Stack gap="sm" align="flex-start">
                    <div>
                      <Title order={3}>{activeMode.title}</Title>
                      <Text c="dimmed" mt={4}>
                        {activeMode.description}
                      </Text>
                    </div>
                    <ThemeIcon size={42} radius="md" variant="light" color="teal">
                      <activeMode.icon size={24} />
                    </ThemeIcon>
                  </Stack>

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
                    activateOnClick={false}
                    onDrop={() => undefined}
                  >
                    <Stack align="center" gap={4}>
                      <ThemeIcon size={38} radius="md" variant="light" color="cyan">
                        <FileText size={21} />
                      </ThemeIcon>
                      <Text fw={600}>拖入 PDF 文件到这里</Text>
                      <Text size="xs" c="dimmed">
                        也可以点击下方按钮批量选择
                      </Text>
                    </Stack>
                  </Dropzone>
                  <Group justify="center">
                    <Button
                      type="button"
                      leftSection={<FolderOpen size={16} />}
                      variant="light"
                      onClick={() => void selectPdfs()}
                    >
                      选择 PDF
                    </Button>
                  </Group>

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

                    {mode === "hardWatermark" && (
                      <Stack gap="sm">
                        <SegmentedControl
                          value={hardWatermarkPreset}
                          onChange={(value) => setHardWatermarkPreset(value as HardWatermarkPreset)}
                          data={[
                            { label: "轻度", value: "light" },
                            { label: "标准", value: "standard" },
                            { label: "强力", value: "strong" },
                          ]}
                        />
                        <Checkbox
                          label="同时清理彩色浅水印"
                          description="适合黑白扫描件；可能使彩色文字、图表或图片褪色"
                          checked={removeColoredWatermark}
                          onChange={(event) => setRemoveColoredWatermark(event.currentTarget.checked)}
                        />
                      </Stack>
                    )}

                    {mode === "annotations" && (
                      <Group grow align="flex-start">
                        <Checkbox
                          label="同时清理页眉文字"
                          description="仅清理页面顶部重复短文本"
                          checked={clearHeaderText}
                          onChange={(event) => setClearHeaderText(event.currentTarget.checked)}
                        />
                        <Checkbox
                          label="同时清理页脚文字"
                          description="仅清理页面底部重复短文本和页码类文本"
                          checked={clearFooterText}
                          onChange={(event) => setClearFooterText(event.currentTarget.checked)}
                        />
                      </Group>
                    )}

                  </Stack>

                  <Group justify="center">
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
                      默认只删除 PDF 注释层对象；勾选后会按选择额外清理页面顶部或底部的重复文字和页码类文本。
                    </Alert>
                  )}
                  {mode === "watermark" && (
                    <Alert color="yellow" variant="light" icon={<Sparkles size={18} />}>
                      无损清理分层软水印、结构化水印和疑似水印的注释对象，支持扫描全能王水印去除。不会按正文文本搜索删除内容，避免误伤原文档。
                    </Alert>
                  )}
                  {mode === "hardWatermark" && (
                    <Alert color="orange" variant="light" icon={<ImageOff size={18} />}>
                      有损擦除浅灰文字或图案水印并生成图片版 PDF。彩色浅水印清理默认关闭，仅建议用于黑白扫描件。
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
                            淘宝@大希软件服务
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

