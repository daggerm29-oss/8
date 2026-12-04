import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { cpus, hostname, release, tmpdir, totalmem } from 'node:os';

const command = (file, args) => execFileSync(file, args, { encoding: 'utf8' }).trim();

export function inspectHost(reference) {
  const host = { name: hostname(), cpu: cpus()[0]?.model, cores: cpus().length,
    memGB: Math.round(totalmem() / 2 ** 30), platform: process.platform, arch: process.arch,
    osRelease: release(), node: process.version, runner: process.env.RUNNER_NAME || hostname() };
  if (!reference) return host;
  let machineId;
  if (host.platform === 'linux') {
    machineId = readFileSync('/etc/machine-id', 'utf8').trim();
    const dmi = (key) => readFileSync('/sys/class/dmi/id/' + key, 'utf8').trim();
    if (!['8', '9', '10', '14', '31', '32'].includes(dmi('chassis_type'))) throw Error('Expected laptop chassis');
    host.model = dmi('product_name');
    host.cores = new Set(command('lscpu', ['-p=SOCKET,CORE']).split('\n').filter((l) => !l.startsWith('#'))).size;
    const device = command('findmnt', ['-n', '-o', 'SOURCE', '-T', tmpdir()]).split('[')[0];
    const devices = command('lsblk', ['-s', '-n', '-r', '-o', 'TYPE,TRAN,ROTA,MODEL', device]);
    const disks = devices.split('\n').filter((row) => row.startsWith('disk '));
    if (!disks.length || disks.some((row) => !/^disk nvme 0\s+\S/.test(row))) throw Error('Fixture must reside on NVMe SSD');
    host.storage = disks.sort();
  } else if (host.platform === 'darwin') {
    const info = JSON.parse(command('system_profiler', ['SPHardwareDataType', '-json'])).SPHardwareDataType[0];
    if (!/MacBook/.test(info.machine_name)) throw Error('Expected MacBook chassis');
    machineId = info.platform_UUID ?? info.platform_uuid;
    host.model = info.machine_model;
    host.cores = Number(command('sysctl', ['-n', 'hw.physicalcpu']));
    const mount = command('df', ['-P', tmpdir()]).split('\n').at(-1).split(/\s+/)[0];
    const volume = command('diskutil', ['info', mount]);
    const store = volume.match(/APFS Physical Store:\s+(disk\d+s\d+)/)?.[1];
    if (!store) throw Error('Cannot identify fixture volume backing device');
    const disk = command('diskutil', ['info', store]);
    if (!/Protocol:\s+(Apple Fabric|PCI-Express|NVMe)/i.test(disk) || !/Solid State:\s+Yes/i.test(disk)) throw Error('Expected internal solid-state storage');
    const inventory = command('system_profiler', ['SPNVMeDataType']);
    const parent = disk.match(/Part of Whole:\s+(disk\d+)/)?.[1];
    if (!parent || !inventory.split('\n').some((l) => l.trim() === 'BSD Name: ' + parent)) throw Error('Fixture backing disk missing from NVMe inventory');
    host.storage = disk.match(/Device \/ Media Name:\s+(.+)/)?.[1] || parent;
  } else if (host.platform === 'win32') {
    const inventory = JSON.parse(command('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', [
      "$ErrorActionPreference = 'Stop'",
      "$chassis = (Get-CimInstance Win32_SystemEnclosure).ChassisTypes",
      "$cpu = Get-CimInstance Win32_Processor",
      "$memory = Get-CimInstance Win32_PhysicalMemory",
      "$disk = Get-Partition -DriveLetter ([IO.Path]::GetPathRoot([IO.Path]::GetTempPath()).Substring(0,1)) | Get-Disk",
      "$physical = @(Get-PhysicalDisk | Where-Object { $_.DeviceId -eq [string]$disk.Number })",
      "if ($physical.Count -ne 1) { throw 'Ambiguous physical storage' }",
      "@{uuid=(Get-CimInstance Win32_ComputerSystemProduct).UUID;chassis=@($chassis);cores=($cpu | Measure-Object NumberOfCores -Sum).Sum;ram=($memory | Measure-Object Capacity -Sum).Sum;model=(Get-CimInstance Win32_ComputerSystem).Model;bus=[string]$disk.BusType;media=[string]$physical[0].MediaType;storage=$disk.FriendlyName} | ConvertTo-Json -Compress",
    ].join('; ')]));
    if (!inventory.chassis.some((type) => [8, 9, 10, 14, 31, 32].includes(type)) ||
        inventory.bus !== 'NVMe' || inventory.media !== 'SSD') throw Error('Expected laptop with NVMe SSD');
    machineId = inventory.uuid;
    host.model = inventory.model;
    host.cores = inventory.cores;
    host.memGB = inventory.ram / 2 ** 30;
    host.storage = inventory.storage;
  } else throw Error('Reference hardware verification unavailable on ' + host.platform);
  if (typeof machineId !== 'string' || !/^[a-f0-9]{32}$/i.test(machineId.replaceAll('-', '')) ||
      /^([0f])\1{31}$/i.test(machineId.replaceAll('-', ''))) throw Error('Missing stable reference machine identity');
  host.machineIdHash = createHash('sha256').update('helix-reference:' + machineId.toLowerCase()).digest('hex');
  if (host.cores !== 8 || host.memGB !== 16 || !(host.arch === 'x64' || (host.arch === 'arm64' && /Apple M/.test(host.cpu)))) {
    throw Error('Expected 8 physical cores, 16 GB, Apple M-class or x64');
  }
  return host;
}
