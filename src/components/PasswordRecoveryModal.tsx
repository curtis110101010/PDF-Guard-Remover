import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Alert,
  Badge,
  Button,
  Collapse,
  Divider,
  Group,
  Modal,
  NumberInput,
  Paper,
  Progress,
  Select,
  Stack,
  Switch,
  Text,
  Textarea,
  TextInput,
} from "@mantine/core";
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  FileText,
  FolderOpen,
  Info,
  KeyRound,
  Play,
  ShieldCheck,
  Square,
} from "lucide-react";

interface PasswordRecoveryModalProps {
  opened: boolean;
  onClose: () => void;
  files: string[];
  externalBusy: boolean;
  isActivated: boolean;
  /** 从「PDF 需要打开密码」提示跳转过来时，指定优先选中的文件 */
  initialFile?: string;
  onPasswordFound: (file: string, password: string) => void;
}

const CHARSET_OPTIONS = [
  { value: "digits", label: "纯数字 0-9" },
  { value: "lower", label: "小写字母 a-z" },
  { value: "upper", label: "大写字母 A-Z" },
  { value: "letters", label: "大小写字母" },
  { value: "alnum", label: "字母 + 数字" },
  { value: "custom", label: "自定义字符集" },
];

const BUILTIN_DICTIONARY_OPTIONS = [
  { value: "none", label: "不启用内置字典" },
  { value: "common-weak", label: "常见弱口令（111 条，几秒跑完）" },
  { value: "digits6", label: "6 位纯数字（100 万条）" },
  { value: "birthday", label: "常见生日 1950–2010（约 4.5 万条）" },
];

const TRIAL_TIME_LIMIT = 300;
const ACTIVATED_TIME_LIMIT = 86400;

const CHARSET_SIZES: Record<RecoverCharset, number> = {
  digits: 10,
  lower: 26,
  upper: 26,
  letters: 52,
  alnum: 62,
  custom: 0,
};

function detectLogicalCores(): number {
  const reported = typeof navigator === "undefined" ? 0 : navigator.hardwareConcurrency;
  return Number.isFinite(reported) && reported > 0 ? Math.floor(reported) : 4;
}

const LOGICAL_CORES = detectLogicalCores();
const AUTO_WORKERS = Math.max(1, LOGICAL_CORES - 1);

function fileName(path: string): string {
  return path.split(/[\\/]/).pop() || path;
}

function formatCount(value: number): string {
  if (!Number.isFinite(value)) return "极大";
  if (value >= 1e8) return `${(value / 1e8).toFixed(2)} 亿`;
  if (value >= 1e4) return `${(value / 1e4).toFixed(1)} 万`;
  return value.toLocaleString("zh-CN");
}

function formatDuration(seconds: number): string {
  if (seconds < 60) return `${Math.round(seconds)} 秒`;
  if (seconds < 3600) return `${(seconds / 60).toFixed(1)} 分钟`;
  return `${(seconds / 3600).toFixed(1)} 小时`;
}

export function PasswordRecoveryModal({
  opened,
  onClose,
  files,
  externalBusy,
  isActivated,
  initialFile = "",
  onPasswordFound,
}: PasswordRecoveryModalProps) {
  const [targetFile, setTargetFile] = useState("");
  const [manualCandidates, setManualCandidates] = useState("");
  const [dictionaryPath, setDictionaryPath] = useState("");
  const [builtinDictionary, setBuiltinDictionary] = useState<RecoverBuiltinDictionary>("common-weak");
  const [moreSourcesOpened, setMoreSourcesOpened] = useState(false);
  const [bruteEnabled, setBruteEnabled] = useState(true);
  const [charset, setCharset] = useState<RecoverCharset>("digits");
  const [customCharset, setCustomCharset] = useState("");
  const [minLength, setMinLength] = useState<number>(4);
  const [maxLength, setMaxLength] = useState<number>(6);
  const [prefix, setPrefix] = useState("");
  const [suffix, setSuffix] = useState("");
  const [workers, setWorkers] = useState<number>(AUTO_WORKERS);
  const [maxCandidates, setMaxCandidates] = useState<number>(2_000_000);
  const [timeLimit, setTimeLimit] = useState<number>(isActivated ? 900 : TRIAL_TIME_LIMIT);
  const maxTimeLimit = isActivated ? ACTIVATED_TIME_LIMIT : TRIAL_TIME_LIMIT;

  const [encryptionInfo, setEncryptionInfo] = useState<PdfEncryptionInfo | null>(null);
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<PdfRecoverProgressState | null>(null);
  const [result, setResult] = useState<PdfRecoverResponse | null>(null);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const cancelledRef = useRef(false);
  const appliedInitialFileRef = useRef("");

  // 激活状态异步就绪后同步时限：未激活收口到 300 秒，激活后恢复 900 秒默认并放宽上限。
  useEffect(() => {
    setTimeLimit((current) => {
      if (!isActivated) return Math.min(current, TRIAL_TIME_LIMIT);
      return current === TRIAL_TIME_LIMIT ? 900 : Math.min(current, ACTIVATED_TIME_LIMIT);
    });
  }, [isActivated]);

  useEffect(() => {
    const tool = window.pdfTool;
    if (!tool?.onRecoverProgress) return undefined;
    return tool.onRecoverProgress((payload) => {
      if (payload?.recover) setProgress(payload.recover);
    });
  }, []);

  useEffect(() => {
    if (!opened) {
      appliedInitialFileRef.current = "";
      return;
    }
    // 从密码提示跳转过来时优先选中该文件，但只应用一次，之后允许用户手动切换目标文件。
    const preferred = initialFile && files.includes(initialFile) ? initialFile : "";
    if (preferred && appliedInitialFileRef.current !== preferred) {
      appliedInitialFileRef.current = preferred;
      setTargetFile(preferred);
      return;
    }
    if (files.length && (!targetFile || !files.includes(targetFile))) {
      setTargetFile(files[0]);
    }
  }, [opened, files, targetFile, initialFile]);

  useEffect(() => {
    if (!opened || !targetFile) {
      setEncryptionInfo(null);
      return undefined;
    }
    const tool = window.pdfTool;
    if (!tool?.getPdfEncryptionInfo) return undefined;
    let cancelled = false;
    void tool
      .getPdfEncryptionInfo(targetFile)
      .then((response) => {
        if (!cancelled) {
          setEncryptionInfo(response.ok && response.encryption ? response.encryption : null);
        }
      })
      .catch(() => {
        if (!cancelled) setEncryptionInfo(null);
      });
    return () => {
      cancelled = true;
    };
  }, [opened, targetFile]);

  const bruteEstimate = useMemo(() => {
    if (!bruteEnabled) return 0;
    const size = charset === "custom"
      ? new Set(Array.from(customCharset)).size
      : CHARSET_SIZES[charset];
    if (!size || maxLength < minLength) return 0;
    let total = 0;
    for (let length = minLength; length <= maxLength; length += 1) {
      total += size ** length;
      if (!Number.isFinite(total) || total > 1e15) return Infinity;
    }
    return total;
  }, [bruteEnabled, charset, customCharset, minLength, maxLength]);

  const fileOptions = useMemo(
    () => files.map((file) => ({ value: file, label: fileName(file) })),
    [files],
  );

  const extraSourceCount = useMemo(() => {
    const manual = manualCandidates.split(/\r?\n/).filter((line) => line.trim()).length;
    return manual + (dictionaryPath ? 1 : 0);
  }, [manualCandidates, dictionaryPath]);

  const percent = progress && progress.total > 0
    ? Math.min(100, (progress.tried / progress.total) * 100)
    : 0;

  const pickOtherFile = async () => {
    const tool = window.pdfTool;
    if (!tool?.selectPdfs) return;
    const picked = await tool.selectPdfs();
    if (picked?.length) {
      setTargetFile(picked[0]);
      setResult(null);
      setError("");
    }
  };

  const pickDictionary = async () => {
    const tool = window.pdfTool;
    if (!tool?.selectDictionaryFile) return;
    const picked = await tool.selectDictionaryFile();
    if (picked) setDictionaryPath(picked);
  };

  const stop = async () => {
    cancelledRef.current = true;
    setRunning(false);
    const tool = window.pdfTool;
    if (tool?.cancelRecover) await tool.cancelRecover();
  };

  const start = async () => {
    const tool = window.pdfTool;
    if (!tool?.recoverPdfPassword) {
      setError("请在 Electron 应用中使用找回密码功能");
      return;
    }
    if (!targetFile) {
      setError("请先选择要找回密码的 PDF 文件");
      return;
    }
    const hasBuiltin = builtinDictionary !== "none";
    if (!manualCandidates.trim() && !dictionaryPath && !hasBuiltin && !bruteEnabled) {
      setError("请至少提供一种候选来源：内置字典、手动候选、自选字典或穷举规则");
      return;
    }
    if (bruteEnabled && (!bruteEstimate || bruteEstimate === 0)) {
      setError("穷举字符集为空或长度范围不正确");
      return;
    }

    cancelledRef.current = false;
    setRunning(true);
    setProgress(null);
    setResult(null);
    setError("");
    setCopied(false);

    try {
      const response = await tool.recoverPdfPassword(targetFile, {
        recoverManualCandidates: manualCandidates,
        recoverDictionaryPath: dictionaryPath,
        recoverBuiltinDictionary: builtinDictionary,
        recoverBruteEnabled: bruteEnabled,
        recoverCharset: charset,
        recoverCustomCharset: customCharset,
        recoverMinLength: minLength,
        recoverMaxLength: maxLength,
        recoverPrefix: prefix,
        recoverSuffix: suffix,
        recoverWorkers: workers,
        recoverMaxCandidates: maxCandidates,
        recoverTimeLimitSeconds: Math.min(timeLimit, maxTimeLimit),
      });
      if (cancelledRef.current) return;
      setResult(response);
      if (response.ok && response.password) {
        onPasswordFound(targetFile, response.password);
      }
      if (!response.ok) {
        setError(response.error || "找回过程未能完成");
      }
      if (response.encryption) setEncryptionInfo(response.encryption);
    } catch (err) {
      if (!cancelledRef.current) {
        setError(err instanceof Error ? err.message : "找回过程发生异常");
      }
    } finally {
      setRunning(false);
    }
  };

  const handleClose = async () => {
    if (running) await stop();
    onClose();
  };

  const copyPassword = async () => {
    if (!result?.password) return;
    try {
      await navigator.clipboard.writeText(result.password);
      setCopied(true);
    } catch {
      setError("复制失败，请手动选中密码复制");
    }
  };

  const renderResult = () => {
    if (!result) return null;
    if (result.reason === "not-encrypted") {
      return (
        <Alert color="blue" variant="light" icon={<Info size={16} />} title="该 PDF 没有打开密码">
          文档未加密，可直接在主界面导入并处理，无需找回密码。
        </Alert>
      );
    }
    if (result.found && result.password !== undefined) {
      const isOwner = result.passwordType === "owner";
      return (
        <Alert color="teal" variant="light" icon={<Check size={16} />} title="已找回打开密码">
          <Stack gap={8}>
            <Paper withBorder radius="md" p="sm" className="recover-password-result">
              <Group justify="space-between" align="center" wrap="nowrap">
                <Text fw={700} size="lg" style={{ fontFamily: "monospace", wordBreak: "break-all" }}>
                  {result.password === "" ? "（空密码）" : result.password}
                </Text>
                {result.password !== "" && (
                  <Button
                    size="compact-xs"
                    variant="light"
                    leftSection={copied ? <Check size={13} /> : <Copy size={13} />}
                    onClick={() => void copyPassword()}
                  >
                    {copied ? "已复制" : "复制"}
                  </Button>
                )}
              </Group>
            </Paper>
            <Text size="xs" c="dimmed">
              匹配类型：{isOwner ? "所有者密码" : "用户打开密码"} · 已尝试 {formatCount(result.tried || 0)} 个候选 ·
              耗时 {formatDuration(result.elapsed || 0)}。密码已自动填入该文件的打开密码，可直接开始处理。
            </Text>
          </Stack>
        </Alert>
      );
    }
    const messages: Record<string, string> = {
      exhausted: "候选范围内未找到匹配的密码。可以补充更多候选口令、扩大长度范围，或换用更贴合的字典。",
      limit: "已达到最大尝试数上限。可提高上限后继续，或先缩小字符集与长度范围。",
      timeout: "已达到时间上限。可提高时限、增加并行核心数，或缩小候选范围后重试。",
    };
    return (
      <Alert color="yellow" variant="light" icon={<AlertCircle size={16} />} title="本次未找到密码">
        {messages[result.reason || "exhausted"] || "找回过程已结束，但未找到匹配的密码。"}
        {" "}共尝试 {formatCount(result.tried || 0)} 个候选，耗时 {formatDuration(result.elapsed || 0)}。
      </Alert>
    );
  };

  return (
    <Modal
      opened={opened}
      onClose={() => void handleClose()}
      title={
        <Group gap={8} align="center">
          <KeyRound size={18} />
          <Text fw={600}>找回 PDF 打开密码</Text>
          <Badge size="xs" variant="light" color="teal">本地计算</Badge>
        </Group>
      }
      size="xl"
      centered
      closeOnClickOutside={!running}
      closeOnEscape={!running}
      styles={{ body: { maxHeight: "74vh", overflowY: "auto" } }}
    >
      <Stack gap="md">
        <Alert color="yellow" variant="light" icon={<ShieldCheck size={16} />} title="仅限本人有权访问的文档">
          <Stack gap={6}>
            <Text size="sm">
              此功能仅用于找回自己或已获授权文档的打开密码，按你提供的候选口令逐一在本地校验。请勿用于未经授权的他人文件；所有计算均在本机完成，不上传任何数据。
            </Text>
            <Text size="sm" fw={500}>
              打开密码找回是一件非常耗时且耗电脑性能的工作，如果你有足够的时间和精力可以尝试自行找回，但愿你的 PDF 文件打开密码不要太复杂。
            </Text>
          </Stack>
        </Alert>

        {initialFile && (
          <Alert color="cyan" variant="light" icon={<Info size={16} />} title="从处理流程跳转而来">
            <Text size="sm">
              文件「{fileName(initialFile)}」的本次处理已跳过，避免任务一直等待输入密码。找回成功后密码会自动填入，重新点击「开始处理」即可继续；若其它文件仍在处理，两项任务会并行运行，速度可能变慢。
            </Text>
          </Alert>
        )}

        <Paper withBorder radius="md" p="sm">
          <Stack gap="xs">
            <Group justify="space-between" align="flex-end" gap="xs" wrap="nowrap">
              <Select
                label="目标 PDF 文件"
                data={fileOptions}
                value={targetFile || null}
                onChange={(value) => {
                  setTargetFile(value || "");
                  setResult(null);
                  setError("");
                }}
                placeholder={files.length ? "从已导入文件中选择" : "请先导入或选择 PDF"}
                searchable
                disabled={running}
                style={{ flex: 1, minWidth: 0 }}
              />
              <Button
                variant="light"
                leftSection={<FileText size={15} />}
                onClick={() => void pickOtherFile()}
                disabled={running}
              >
                选择其他 PDF
              </Button>
            </Group>
            {targetFile && (
              <Text size="xs" c="dimmed" truncate title={targetFile}>
                {targetFile}
              </Text>
            )}
            {encryptionInfo && (
              <Group gap="xs" align="center">
                <Badge size="sm" variant="light" color={encryptionInfo.encrypted ? "orange" : "gray"}>
                  {encryptionInfo.encrypted ? encryptionInfo.algorithm : "未加密"}
                </Badge>
                {encryptionInfo.encrypted && (
                  <Text size="xs" c="dimmed">
                    加密版本 V{encryptionInfo.V} / R{encryptionInfo.R}
                    {encryptionInfo.R >= 5 ? " · AES-256 校验较慢，建议优先使用字典或缩小穷举范围" : ""}
                  </Text>
                )}
              </Group>
            )}
          </Stack>
        </Paper>

        <Divider label="候选口令来源" labelPosition="left" />

        <Select
          label="内置常用字典"
          description="软件自带、按规则在本地生成；不落地字典文件，也不含任何第三方泄露密码库"
          data={BUILTIN_DICTIONARY_OPTIONS}
          value={builtinDictionary}
          onChange={(value) => setBuiltinDictionary((value as RecoverBuiltinDictionary) || "none")}
          disabled={running}
        />

        <Button
          variant="subtle"
          color="gray"
          fullWidth
          justify="space-between"
          rightSection={moreSourcesOpened ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
          onClick={() => setMoreSourcesOpened((value) => !value)}
        >
          <Group gap={8} align="center" wrap="nowrap">
            <Text size="sm">更多候选来源（手动候选 / 自选字典文件）</Text>
            {extraSourceCount > 0 && (
              <Badge size="xs" variant="light" color="teal">{extraSourceCount} 项已配置</Badge>
            )}
          </Group>
        </Button>

        <Collapse expanded={moreSourcesOpened}>
          <Stack gap="md" pt="xs">
            <Textarea
              label="手动候选（每行一个，优先尝试）"
              description="把你还记得的、可能用过的密码逐行写下，例如生日、工号、常用密码等"
              placeholder={"123456\nabc@2024\n19900101"}
              minRows={3}
              maxRows={6}
              autosize
              value={manualCandidates}
              onChange={(event) => setManualCandidates(event.currentTarget.value)}
              disabled={running}
            />

            <Group align="flex-end" gap="xs" wrap="nowrap">
              <TextInput
                label="密码字典文件（可选，每行一个候选）"
                description="由你自行准备的 .txt 字典，可与内置预设同时使用"
                placeholder="未选择字典文件"
                value={dictionaryPath}
                readOnly
                style={{ flex: 1, minWidth: 0 }}
              />
              <Button
                variant="light"
                leftSection={<FolderOpen size={15} />}
                onClick={() => void pickDictionary()}
                disabled={running}
              >
                选择字典
              </Button>
              {dictionaryPath && (
                <Button variant="subtle" color="gray" onClick={() => setDictionaryPath("")} disabled={running}>
                  清除
                </Button>
              )}
            </Group>

            <Text size="xs" c="dimmed">
              各来源可叠加使用，按「手动候选 → 内置字典 → 自选字典 → 穷举」顺序逐一尝试，命中即停止。
            </Text>
          </Stack>
        </Collapse>

        <Paper withBorder radius="md" p="sm">
          <Stack gap="sm">
            <Switch
              label="按规则穷举候选口令"
              description="适合只记得「大概是 6 位数字」「前缀是 abc 后面跟 4 位数字」这类情况"
              checked={bruteEnabled}
              onChange={(event) => setBruteEnabled(event.currentTarget.checked)}
              disabled={running}
            />
            {bruteEnabled && (
              <>
                <Group grow align="flex-start">
                  <Select
                    label="字符集"
                    data={CHARSET_OPTIONS}
                    value={charset}
                    onChange={(value) => setCharset((value as RecoverCharset) || "digits")}
                    disabled={running}
                  />
                  {charset === "custom" && (
                    <TextInput
                      label="自定义字符"
                      placeholder="直接写出所有可能出现的字符"
                      value={customCharset}
                      onChange={(event) => setCustomCharset(event.currentTarget.value)}
                      disabled={running}
                    />
                  )}
                </Group>
                <Group grow align="flex-start">
                  <NumberInput label="最短长度" min={1} max={12} value={minLength}
                    onChange={(value) => setMinLength(Number(value) || 1)} disabled={running} />
                  <NumberInput label="最长长度" min={1} max={12} value={maxLength}
                    onChange={(value) => setMaxLength(Number(value) || 1)} disabled={running} />
                  <TextInput label="固定前缀（可选）" value={prefix}
                    onChange={(event) => setPrefix(event.currentTarget.value)} disabled={running} />
                  <TextInput label="固定后缀（可选）" value={suffix}
                    onChange={(event) => setSuffix(event.currentTarget.value)} disabled={running} />
                </Group>
                <Text size="xs" c={bruteEstimate > 5_000_000 ? "red" : "dimmed"}>
                  预计组合数：{formatCount(bruteEstimate)} 种
                  {bruteEstimate > 5_000_000
                    ? " · 组合数过大，纯 CPU 校验会很慢，建议缩小长度或改用字典"
                    : " · 密码越简单、范围越小，找回越快"}
                </Text>
                <Text size="xs" c="dimmed">
                  提示：一般 PDF 的打开密码多为 6 位起步（常见是 6 位纯数字或生日）；若已确认长度，把最短、最长设为同一位数可省去大量无效尝试。进度条的预计总数还包含内置字典与手动候选。
                </Text>
                {builtinDictionary === "digits6" && bruteEnabled && charset === "digits" && (
                  <Text size="xs" c="orange">
                    内置「6 位纯数字」已覆盖 6 位数字范围，若穷举也设为纯数字 6 位会重复尝试，建议二选一。
                  </Text>
                )}
              </>
            )}
          </Stack>
        </Paper>

        <Divider label="运行限制" labelPosition="left" />
        <Group grow align="flex-start">
          <NumberInput
            label="并行核心数"
            min={1} max={LOGICAL_CORES} value={workers}
            onChange={(value) => setWorkers(Number(value) || 1)}
            disabled={running}
          />
          <NumberInput
            label="最大尝试数"
            min={1} max={20_000_000} step={100_000} value={maxCandidates}
            onChange={(value) => setMaxCandidates(Number(value) || 1)}
            disabled={running}
          />
          <NumberInput
            label="时间上限（秒）"
            min={1} max={maxTimeLimit} step={60} value={timeLimit}
            onChange={(value) => setTimeLimit(Number(value) || 1)}
            disabled={running}
          />
        </Group>
        <Group justify="space-between" align="flex-start" gap="xs" wrap="wrap" mt={-8}>
          <Stack gap={2} style={{ flex: 1, minWidth: 260 }}>
            <Text size="xs" c="dimmed">
              检测到 {LOGICAL_CORES} 个逻辑核心，默认使用 {AUTO_WORKERS} 个（留 1 核给系统与界面）；达到最大尝试数或时间上限后自动停止。
            </Text>
            {!isActivated && (
              <Text size="xs" c="orange">
                未激活版本单次找回最多 {TRIAL_TIME_LIMIT} 秒，激活后可放宽至 {ACTIVATED_TIME_LIMIT} 秒。
              </Text>
            )}
          </Stack>
          {workers !== AUTO_WORKERS && (
            <Button
              variant="subtle"
              size="compact-xs"
              color="gray"
              onClick={() => setWorkers(AUTO_WORKERS)}
              disabled={running}
            >
              恢复自动（{AUTO_WORKERS}）
            </Button>
          )}
        </Group>

        {error && (
          <Alert color="red" variant="light" icon={<AlertCircle size={16} />} withCloseButton onClose={() => setError("")}>
            {error}
          </Alert>
        )}

        {(running || progress) && (
          <Paper withBorder radius="md" p="sm">
            <Stack gap={6}>
              <Group justify="space-between" align="center">
                <Text size="sm" fw={600}>
                  {running ? "正在逐一校验候选口令..." : "本轮校验已结束"}
                </Text>
                {running && <Badge size="xs" variant="light" color="teal">{progress?.workers || workers} 核心并行</Badge>}
              </Group>
              <Progress value={percent} color="teal" size="sm" radius="xl" animated={running} />
              <Group justify="space-between" gap="xs" wrap="wrap">
                <Text size="xs" c="dimmed">
                  已尝试 {formatCount(progress?.tried || 0)} / 预计 {formatCount(progress?.total || 0)}
                </Text>
                <Text size="xs" c="dimmed">
                  {progress?.speed || 0} 个/秒 · {formatDuration(progress?.elapsed || 0)}
                </Text>
              </Group>
              {progress?.current && (
                <Text size="xs" c="dimmed" truncate>
                  当前候选：<span style={{ fontFamily: "monospace" }}>{progress.current}</span>
                </Text>
              )}
            </Stack>
          </Paper>
        )}

        {renderResult()}

        <Group justify="space-between" gap="xs">
          <Text size="xs" c="dimmed" style={{ maxWidth: 420 }}>
            提示：PDF 加密不可逆，找回本质是逐个验证你提供的候选口令；复杂长密码在普通电脑上可能无法在有限时间内命中。
          </Text>
          <Group gap="xs">
            {running ? (
              <Button color="red" variant="light" leftSection={<Square size={14} />} onClick={() => void stop()}>
                停止
              </Button>
            ) : (
              <Button
                leftSection={<Play size={15} />}
                onClick={() => void start()}
                disabled={externalBusy}
                title={externalBusy ? "请先等待当前批处理任务结束" : undefined}
              >
                开始找回
              </Button>
            )}
            <Button variant="subtle" color="gray" onClick={() => void handleClose()}>
              关闭
            </Button>
          </Group>
        </Group>
      </Stack>
    </Modal>
  );
}
