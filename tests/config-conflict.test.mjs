import {test} from 'node:test';
import assert from 'node:assert/strict';
import {build} from 'esbuild';
const result=await build({stdin:{contents:`export * from './src/settings/conflict-model'; export * from './src/settings/conflict-choices'; export * from './src/settings/conflict-features'; export * from './src/settings/sync-detector';`,resolveDir:process.cwd(),loader:'ts'},bundle:true,platform:'node',format:'cjs',write:false,logLevel:'silent'});
const module={exports:{}};new Function('module','exports',result.outputFiles[0].text)(module,module.exports);
const {conflictSections,resolveConfiguration,conflictValueText,detectSyncPlugins,ConfigConflictChoices,conflictFeaturePages}=module.exports;
const config=(phone,other='local')=>({LANGUAGE:other,DEVICE_MANAGEMENT:{enabled:true,defaultPresets:{phone:'p1',computer:'c1',tablet:''},presets:{phone,computer:[{id:'c1',name:'Computer',plugins:{}}],tablet:[]}}});
test('every changed preset is exposed regardless of the current device or filter',()=>{
    const a=config([{id:'p1',name:'Phone',plugins:{tasks:{enabled:true,delay:'1'}}}]);
    const b=config([{id:'p1',name:'Phone',plugins:{tasks:{enabled:false,delay:'2'}}},{id:'p2',name:'New phone'}],'remote');
    const sections=conflictSections(a,b,{'data/icons.css':'one'},{'data/icons.css':'two'});
    assert.deepEqual(sections.map(item=>item.id),['preset:phone:p1','preset:phone:p2','settings']);
    assert.ok(sections[0].differences.some(item=>item.path.join('.')==='plugins.tasks.enabled'));
    assert.throws(()=>resolveConfiguration(a,b,sections,new Map(),{},{}),/every/);
    const choices=new Map(sections.map(item=>[item.id,'incoming']));choices.set('preset:phone:p1','local');
    const resolved=resolveConfiguration(a,b,sections,choices,{'data/icons.css':'one'},{'data/icons.css':'two'});
    assert.equal(resolved.value.LANGUAGE,'remote');assert.equal(resolved.value.DEVICE_MANAGEMENT.presets.phone[0].plugins.tasks.enabled,true);
    assert.equal(resolved.value.DEVICE_MANAGEMENT.presets.phone[1].id,'p2');assert.equal(resolved.value.DEVICE_MANAGEMENT.presets.computer[0].id,'c1');
    assert.equal(resolved.files['data/icons.css'],'two');assert.equal(a.LANGUAGE,'local');
});
test('explicit deletion choices remove presets and repair a dangling default',()=>{
    const a=config([{id:'p1',name:'Old'},{id:'p2',name:'Kept'}]),b=config([{id:'p2',name:'Kept'}]);
    const sections=conflictSections(a,b,{},{}),choices=new Map(sections.map(item=>[item.id,'incoming']));
    const resolved=resolveConfiguration(a,b,sections,choices,{},{}).value;
    assert.deepEqual(resolved.DEVICE_MANAGEMENT.presets.phone.map(item=>item.id),['p2']);assert.equal(resolved.DEVICE_MANAGEMENT.defaultPresets.phone,'p2');
});
test('readable values redact secrets recursively instead of dumping credentials',()=>{
    const word=key=>key;
    assert.equal(conflictValueText('secret-value',['githubToken'],word),'set');
    const text=conflictValueText({apiKey:'secret-value',enabled:true},[],word);
    assert.equal(text.includes('secret-value'),false);assert.ok(text.includes('on'));
});
test('manifest source markers never create a configuration conflict',()=>{
    const local={Plugins:[{id:'custom',name:'Alias',desc:'Custom',group:'work',manifestName:'Old name',manifestDescription:'Old description'}]};
    const remote={Plugins:[{id:'custom',name:'Alias',desc:'Custom',group:'work',manifestName:'New name',manifestDescription:'New description'}]};
    assert.deepEqual(conflictSections(local,remote,{},{}),[]);
});
test('on-demand choices are user configuration and remain selectable',()=>{
    const local={ON_DEMAND:{plugins:['a'],ribbon:true,views:true,menus:true}};
    const remote={ON_DEMAND:{plugins:['b'],ribbon:false,views:true,menus:true}};
    const sections=conflictSections(local,remote,{}, {});
    assert.equal(sections.length,1);
    assert.ok(sections[0].differences.some(item=>item.path.join('.')==='ON_DEMAND.plugins'));
    assert.ok(sections[0].differences.some(item=>item.path.join('.')==='ON_DEMAND.ribbon'));
});
test('realtime sync detection keeps supported registered IDs and excludes batch sync plugins',()=>{
    const ids=new Set(['sync-engine','easy-sync','remotely-save','nutstore-sync','fast-note-sync','obsidian-livesync']);
    assert.deepEqual(detectSyncPlugins(ids,true).map(item=>item.id),['sync-engine','nutstore-sync','fast-note-sync','obsidian-livesync','sync']);
    assert.deepEqual(detectSyncPlugins(new Set(['easy-sync','remotely-save','remotelysave','selfhostlivsync']),false),[]);
    assert.deepEqual(detectSyncPlugins(new Set(),true).map(item=>item.id),['sync']);
});
test('item source chips preview and select the matching plugin without changing either preserved version',()=>{
    const local=config([{id:'p1',name:'Phone',plugins:{tasks:{enabled:true,delay:'fast'},other:{enabled:true,delay:''}}}]);
    const remote=structuredClone(local);remote.DEVICE_MANAGEMENT.presets.phone[0].plugins.tasks={enabled:false,delay:'slow'};
    remote.DEVICE_MANAGEMENT.presets.phone[0].plugins.other.enabled=false;
    const choices=new ConfigConflictChoices('conflict',local,remote),item={kind:'plugin',id:'tasks',presetId:'p1'};
    choices.setFiles({},{});assert.equal(choices.itemSide(item),'local');assert.equal(choices.itemValue(item).enabled,true);
    choices.toggleItem(item);assert.equal(choices.itemSide(item),'incoming');assert.equal(choices.itemValue(item).enabled,false);
    assert.equal(choices.itemValue(item).delay,'slow');assert.equal(choices.sectionSide('preset:phone:p1'),'mixed');
    assert.equal(choices.result().value.DEVICE_MANAGEMENT.presets.phone[0].plugins.other.enabled,true);
    assert.equal(local.DEVICE_MANAGEMENT.presets.phone[0].plugins.tasks.enabled,true);
    choices.toggleItem(item);assert.equal(choices.itemSide(item),'local');assert.equal(choices.itemValue(item).enabled,true);
    assert.deepEqual(choices.result().value,local);
});
test('an absent plugin item reports no value so the row can show its removed state',()=>{
    const local={Plugins:[{id:'tasks',enabled:true}]},remote={Plugins:[]};
    const choices=new ConfigConflictChoices('absent',local,remote);choices.setFiles({},{});
    const item={kind:'plugin',id:'tasks'};
    assert.equal(choices.itemSide(item),'local');
    choices.toggleItem(item);
    assert.equal(choices.itemSide(item),'incoming');
    assert.equal(choices.itemValue(item),undefined);
});
test('selecting a parent item clears finer overrides so the resolved value follows the visible choice',()=>{
    const local={GROUPS:[{id:'g',name:'Local'}]},remote={GROUPS:[{id:'g',name:'Remote'}]};
    const choices=new ConfigConflictChoices('parent',local,remote);choices.setFiles({},{});
    choices.selectItem({kind:'path',id:'settings',path:['GROUPS','@g','name']},'incoming');
    assert.equal(choices.itemValue({kind:'field',id:'GROUPS'})[0].name,'Remote');
    choices.selectItem({kind:'field',id:'GROUPS'},'local');
    assert.equal(choices.itemValue({kind:'field',id:'GROUPS'})[0].name,'Local');
});
test('a whole plugin-list choice stays below a finer per-plugin choice',()=>{
    const local={Plugins:[{id:'tasks',enabled:true,note:''},{id:'calendar',enabled:true,note:''}]};
    const remote={Plugins:[{id:'tasks',enabled:false,note:''},{id:'calendar',enabled:false,note:''}]};
    const choices=new ConfigConflictChoices('conflict',local,remote);choices.setFiles({},{});
    choices.selectItem({kind:'field',id:'Plugins'},'incoming');
    choices.selectItem({kind:'plugin',id:'tasks'},'local');
    const value=choices.result().value;
    assert.equal(value.Plugins.find(item=>item.id==='tasks').enabled,true);
    assert.equal(value.Plugins.find(item=>item.id==='calendar').enabled,false);
});
test('a setting-category row selects only that category and leaves the other categories on the base side',()=>{
    const local={LANGUAGE:'en',RECENT_INSTALL_DAYS:7,TAGS:[{id:'tools',name:'工具'}]};
    const remote={LANGUAGE:'zh',RECENT_INSTALL_DAYS:30,TAGS:[{id:'startup',name:'启动'}]};
    const choices=new ConfigConflictChoices('conflict',local,remote);choices.setFiles({},{});
    choices.selectItem({kind:'field',id:'LANGUAGE'},'incoming');
    assert.equal(choices.itemSide({kind:'field',id:'LANGUAGE'}),'incoming');
    assert.equal(choices.itemSide({kind:'field',id:'RECENT_INSTALL_DAYS'}),'local');
    const value=choices.result().value;
    assert.equal(value.LANGUAGE,'zh');assert.equal(value.RECENT_INSTALL_DAYS,7);
    assert.deepEqual(value.TAGS,[{id:'tools',name:'工具'}]);
});
test('preset choices and item chips share state while the same plugin in another preset remains independent',()=>{
    const local=config([{id:'p1',name:'Phone',plugins:{tasks:{enabled:true}}}]);
    local.DEVICE_MANAGEMENT.presets.computer[0].plugins.tasks={enabled:true};
    const remote=structuredClone(local);remote.DEVICE_MANAGEMENT.presets.phone[0].plugins.tasks.enabled=false;
    remote.DEVICE_MANAGEMENT.presets.computer[0].plugins.tasks.enabled=false;
    const choices=new ConfigConflictChoices('conflict',local,remote);choices.setFiles({},{});
    const phone={kind:'plugin',id:'tasks',presetId:'p1'},computer={kind:'plugin',id:'tasks',presetId:'c1'};
    choices.toggleItem(phone);assert.equal(choices.itemSide(computer),'local');assert.equal(choices.itemValue(computer).enabled,true);
    choices.selectSection('preset:phone:p1','local');assert.equal(choices.itemSide(phone),'local');
    choices.selectSection('preset:phone:p1','incoming');assert.equal(choices.itemSide(phone),'incoming');assert.equal(choices.itemValue(phone).enabled,false);
});
test('installed metadata alone never produces a source chip or overwrites another plugin selection',()=>{
    const local={Plugins:[{id:'tasks',version:'1',enabled:true,note:'local'},{id:'other',enabled:true}]};
    const remote={Plugins:[{id:'tasks',version:'2',enabled:true,note:'remote'},{id:'other',enabled:false}]};
    const choices=new ConfigConflictChoices('conflict',local,remote);choices.setFiles({},{});
    choices.toggleItem({kind:'plugin',id:'tasks'});
    const result=choices.result().value;assert.equal(result.Plugins[0].note,'remote');assert.equal(result.Plugins[0].version,'1');assert.equal(result.Plugins[1].enabled,true);
    const metadata=new ConfigConflictChoices('metadata',{Plugins:[{id:'tasks',enabled:true,version:'1'}]},{Plugins:[{id:'tasks',enabled:true,version:'2'}]});
    assert.equal(metadata.itemSide({kind:'plugin',id:'tasks'}),undefined);
});
test('generated file copies are not user sections and follow the overall settings source',()=>{
    const local=config([{id:'p1',name:'Phone',plugins:{tasks:{enabled:true}}}]),remote=structuredClone(local);
    remote.DEVICE_MANAGEMENT.presets.phone[0].plugins.tasks.enabled=false;
    const choices=new ConfigConflictChoices('conflict',local,remote),item={kind:'plugin',id:'tasks',presetId:'p1'};
    choices.toggleItem(item);assert.throws(()=>choices.result(),/not ready/);
    choices.setFiles({'data/icons.css':'local'},{'data/icons.css':'remote'});
    assert.equal(choices.sections.some(section=>section.id==='file:data/icons.css'),false);
    assert.equal(choices.itemSide(item),'incoming');assert.equal(choices.result().files['data/icons.css'],'local');
    choices.selectAll('incoming');assert.equal(choices.result().files['data/icons.css'],'remote');
});
test('the list source chip switches all listed plugin choices and reports individual exceptions as mixed',()=>{
    const local=config([{id:'p1',name:'Phone',plugins:{tasks:{enabled:true},other:{enabled:true}}}]),remote=structuredClone(local);
    remote.DEVICE_MANAGEMENT.presets.phone[0].plugins.tasks.enabled=false;remote.DEVICE_MANAGEMENT.presets.phone[0].plugins.other.enabled=false;
    remote.DEVICE_MANAGEMENT.presets.phone[0].filters={search:'keep this separate'};
    const choices=new ConfigConflictChoices('conflict',local,remote);choices.setFiles({},{});
    assert.equal(choices.listSide(['tasks','other'],'p1'),'local');choices.toggleList(['tasks','other'],'p1');
    assert.equal(choices.listSide(['tasks','other'],'p1'),'incoming');assert.equal(choices.itemValue({kind:'plugin',id:'other',presetId:'p1'}).enabled,false);
    assert.equal(choices.result().value.DEVICE_MANAGEMENT.presets.phone[0].filters,undefined);
    choices.toggleItem({kind:'plugin',id:'tasks',presetId:'p1'});assert.equal(choices.listSide(['tasks','other'],'p1'),'mixed');
    choices.toggleList(['tasks','other'],'p1');assert.equal(choices.listSide(['tasks','other'],'p1'),'incoming');
    choices.toggleList(['tasks','other'],'p1');assert.equal(choices.listSide(['tasks','other'],'p1'),'local');
});

test('feature markers locate off-screen preset filters, Ribbon, appearance and generic settings independently',()=>{
    const local=config([{id:'p1',name:'Phone',plugins:{tasks:{enabled:true}},filters:{search:''},ribbon:[],appearance:{theme:''}}]);
    const incoming=structuredClone(local),phone=incoming.DEVICE_MANAGEMENT.presets.phone[0];
    phone.filters.search='changed';phone.ribbon=[{name:'Changed'}];phone.appearance.theme='Changed';incoming.LANGUAGE='zh';
    const choices=new ConfigConflictChoices('features',local,incoming);choices.setFiles({},{});
    assert.deepEqual([...conflictFeaturePages(choices)].sort(),['plugins','ribbon','settings','themes']);
    const added=structuredClone(local);added.DEVICE_MANAGEMENT.presets.phone.push({id:'p2',name:'Another phone'});
    assert.deepEqual([...conflictFeaturePages(new ConfigConflictChoices('added',local,added))],['devices']);
});

test('feature markers ignore generated records but keep user-edited device names',()=>{
    const local=config([{id:'p1',name:'Phone',updatedAt:1,plugins:{tasks:{enabled:true}}}]);
    local.Plugins=[{id:'tasks',version:'1',latestVersion:'2',enabled:true}];
    const incoming=structuredClone(local);incoming.Plugins[0].version='2';incoming.DEVICE_MANAGEMENT.presets.phone[0].updatedAt=2;
    const choices=new ConfigConflictChoices('metadata',local,incoming);
    choices.setFiles({'data/devices/device.json':'{"id":"device","name":"Phone","lastSeen":1}'},
        {'data/devices/device.json':'{"id":"device","name":"Phone","lastSeen":2}'});
    assert.deepEqual([...conflictFeaturePages(choices)],[]);
    choices.setFiles({'data/devices/device.json':'{"id":"device","name":"Phone"}','data/icons.css':'old'},
        {'data/devices/device.json':'{"id":"device","name":"Renamed"}','data/icons.css':'new'});
    assert.deepEqual([...conflictFeaturePages(choices)],[]);
    const deviceLocal=config([]),deviceRemote=structuredClone(deviceLocal);
    deviceLocal.DEVICE_MANAGEMENT.devices=[{id:'device',name:'Phone',type:'phone'}];
    deviceRemote.DEVICE_MANAGEMENT.devices=[{id:'device',name:'Renamed',type:'phone'}];
    const deviceChoices=new ConfigConflictChoices('device-name',deviceLocal,deviceRemote);deviceChoices.setFiles({},{});
    assert.deepEqual([...conflictFeaturePages(deviceChoices)],['devices']);
});

test('feature markers distinguish install and transfer changes from general settings',()=>{
    const choices=new ConfigConflictChoices('top-level',
        {RIBBON_GROUPS:[],BETA_SOURCES:[],TRANSFER_DEFAULT_PATH:'',Plugins:[{id:'tasks',enabled:true,note:'one'}]},
        {RIBBON_GROUPS:[{id:'group'}],BETA_SOURCES:[{id:'source'}],TRANSFER_DEFAULT_PATH:'packs',Plugins:[{id:'tasks',enabled:true,note:'two'}]});
    assert.deepEqual([...conflictFeaturePages(choices)].sort(),['install','plugins','ribbon','transfer']);
});

test('all-source selection replaces mixed item, preset, settings and file choices in one operation',()=>{
    const local=config([{id:'p1',name:'Phone',plugins:{tasks:{enabled:true}}},{id:'p2',name:'Remove remotely',plugins:{}}]);
    local.Plugins=[{id:'tasks',enabled:true,note:'local'}];
    const incoming=structuredClone(local);incoming.LANGUAGE='remote';incoming.Plugins[0].note='remote';
    incoming.DEVICE_MANAGEMENT.presets.phone=[{id:'p1',name:'Remote phone',plugins:{tasks:{enabled:false}}}];
    incoming.DEVICE_MANAGEMENT.presets.computer[0].plugins.tasks={enabled:false};
    incoming.DEVICE_MANAGEMENT.presets.tablet=[{id:'t1',name:'Remote tablet',plugins:{}}];
    incoming.DEVICE_MANAGEMENT.defaultPresets.tablet='t1';
    const choices=new ConfigConflictChoices('all',local,incoming);
    choices.setFiles({'data/icons.css':'local icons','data/devices/removed.json':'local device'},
        {'data/icons.css':'remote icons','data/devices/added.json':'remote device'});
    choices.toggleItem({kind:'plugin',id:'tasks',presetId:'p1'});
    assert.equal(choices.allSide(),'mixed');choices.result(); // Populate the preview cache before replacing it.
    choices.selectAll('incoming');
    assert.equal(choices.allSide(),'incoming');assert.ok(choices.sections.every(section=>choices.sectionSide(section.id)==='incoming'));
    assert.deepEqual(choices.result(),{value:incoming,files:{'data/icons.css':'remote icons','data/devices/removed.json':'local device','data/devices/added.json':null}});
    choices.toggleItem({kind:'plugin',id:'tasks',presetId:'p1'});assert.equal(choices.allSide(),'mixed');
    choices.selectAll('local');
    assert.equal(choices.allSide(),'local');assert.equal(choices.itemSide({kind:'plugin',id:'tasks',presetId:'p1'}),'local');
    assert.deepEqual(choices.result(),{value:local,files:{'data/icons.css':'local icons','data/devices/removed.json':'local device','data/devices/added.json':null}});
    assert.equal(local.DEVICE_MANAGEMENT.presets.phone[0].plugins.tasks.enabled,true);
});

test('all-source actions wait for file copies and report no source when there are no differences',()=>{
    const choices=new ConfigConflictChoices('not-ready',{enabled:true},{enabled:false});
    choices.toggleItem({kind:'field',id:'enabled'});
    assert.equal(choices.allSide(),undefined);assert.throws(()=>choices.selectAll('local'),/not ready/);
    assert.equal(choices.itemSide({kind:'field',id:'enabled'}),'incoming');
    choices.setFiles({'data/icons.css':'old'},{'data/icons.css':'new'});assert.equal(choices.allSide(),'mixed');
    choices.selectAll('incoming');assert.equal(choices.allSide(),'incoming');
    const equal=new ConfigConflictChoices('same',{enabled:true},{enabled:true});equal.setFiles({},{});
    assert.equal(equal.allSide(),undefined);equal.selectAll('incoming');assert.equal(equal.allSide(),undefined);
});

test('known bookkeeping differences do not manufacture duplicate presets, settings or feature markers',()=>{
    const local=config([{id:'p1',name:'Phone',updatedAt:1,plugins:{tasks:{enabled:true}}}]);
    local.Plugins=[{id:'tasks',enabled:true,version:'1',latestVersion:'2',error:'old check'}];
    local.DEVICE_MANAGEMENT.devices=[{id:'phone',name:'Phone',lastSeen:1,updatedAt:1}];
    local.MIGRATION_VERSION='1';local._bpmRevision={id:'old'};
    const remote=structuredClone(local);remote.Plugins[0].version='2';remote.Plugins[0].error='new check';
    remote.DEVICE_MANAGEMENT.presets.phone[0].updatedAt=2;remote.DEVICE_MANAGEMENT.devices[0].lastSeen=2;
    remote.DEVICE_MANAGEMENT.devices[0].updatedAt=2;remote.MIGRATION_VERSION='2';remote._bpmRevision={id:'new'};
    const choices=new ConfigConflictChoices('bookkeeping',local,remote);choices.setFiles({},{});
    assert.deepEqual(choices.sections,[]);assert.deepEqual([...conflictFeaturePages(choices)],[]);
    assert.equal(choices.itemSide({kind:'field',id:'Plugins'}),undefined);
    assert.equal(choices.itemSide({kind:'preset',id:'p1'}),undefined);
});

test('generated device and icon files never create conflict sections',()=>{
    const path='data/devices/phone.json',local='{"id":"phone","name":"Phone","lastSeen":1,"updatedAt":1}',
        reordered='{\n  "updatedAt": 2, "name": "Phone", "id": "phone", "lastSeen": 2, "_bpmRevision": {"id":"other"}\n}';
    assert.deepEqual(conflictSections({}, {}, {[path]:local}, {[path]:reordered}),[]);
    for(const [left,right] of [[local,null],['null',null],['invalid','"invalid"'],[local,local.replace('Phone','Renamed')]]) {
        assert.deepEqual(conflictSections({}, {}, {[path]:left}, {[path]:right}),[]);
    }
    assert.deepEqual(conflictSections({}, {}, {'data/icons.css':'svg {}'}, {'data/icons.css':'svg { }'}),[]);
});

test('generated source receipts stay out of conflicts while unknown user fields remain',()=>{
    const local={PLUGIN_INSTALLATIONS:{tasks:{version:'1',source:{kind:'github',repo:'owner/old'}}},
        custom:{version:'1',updatedAt:1,lastSeen:1},DEVICE_MANAGEMENT:{presets:{phone:[{id:'p1',name:'Phone',plugins:{tasks:{enabled:true,version:'custom'}}}]}}};
    const remote=structuredClone(local);remote.PLUGIN_INSTALLATIONS.tasks.version='2';
    remote.PLUGIN_INSTALLATIONS.tasks.source.repo='owner/new';remote.custom.updatedAt=2;
    remote.DEVICE_MANAGEMENT.presets.phone[0].plugins.tasks.version='changed custom';
    const choices=new ConfigConflictChoices('real-fields',local,remote);choices.setFiles({},{});
    assert.deepEqual(choices.sections.map(section=>section.id),['preset:phone:p1','settings']);
    assert.equal(choices.sections[1].differences.some(diff=>diff.path[0]==='PLUGIN_INSTALLATIONS'),false);
    assert.ok(choices.sections[1].differences.some(diff=>diff.path.join('.')==='custom.updatedAt'));
    assert.deepEqual([...conflictFeaturePages(choices)].sort(),['plugins','settings']);
});

test('unfamiliar preset shapes and preset ordering remain visible and selectable',()=>{
    for(const [local,remote] of [
        [{DEVICE_MANAGEMENT:{presets:{phone:[{id:'a'},{id:'b'}],watch:[{id:'w',version:'one'}]}}},
            {DEVICE_MANAGEMENT:{presets:{phone:[{id:'b'},{id:'a'}],watch:[{id:'w',version:'one'}]}}}],
        [{DEVICE_MANAGEMENT:{presets:{watch:[{version:'one'}]}}}, {DEVICE_MANAGEMENT:{presets:{watch:[{version:'two'}]}}}],
    ]) {
        const choices=new ConfigConflictChoices('structure',local,remote);choices.setFiles({},{});
        assert.ok(choices.sections.length>0);assert.ok(choices.sections.every(section=>section.differences.length>0));
        choices.selectAll('incoming');assert.deepEqual(choices.result().value,remote);
    }
});

test('preset structure differences remain selectable beside ordinary settings and preset content changes',()=>{
    const local={LANGUAGE:'en',DEVICE_MANAGEMENT:{presets:{
        phone:[{id:'a',name:'A'},{id:'b',name:'B'}],watch:[{id:'w',custom:'local'}],tablet:[{id:'same',name:'One'},{id:'same',name:'Two'}],
    }}};
    const remote=structuredClone(local);remote.LANGUAGE='fr';remote.DEVICE_MANAGEMENT.presets.phone.reverse();
    remote.DEVICE_MANAGEMENT.presets.phone[1].name='Changed A';
    remote.DEVICE_MANAGEMENT.presets.watch[0].custom='remote';remote.DEVICE_MANAGEMENT.presets.tablet[1].name='Changed Two';
    const choices=new ConfigConflictChoices('combined',local,remote);choices.setFiles({},{});
    assert.deepEqual(choices.sections.map(section=>section.id),['preset:phone:a','settings']);
    assert.ok(choices.sections[1].differences.some(diff=>diff.path.join('.')==='DEVICE_MANAGEMENT.presets.phone'));
    assert.ok(choices.sections[1].differences.some(diff=>diff.path.join('.')==='DEVICE_MANAGEMENT.presets.watch'));
    choices.selectAll('incoming');assert.deepEqual(choices.result().value,remote);
    choices.selectAll('local');assert.deepEqual(choices.result().value,local);
});

test('the supported legacy single-preset shape is equivalent to its array form without hiding custom state',()=>{
    const local={DEVICE_MANAGEMENT:{presets:{phone:{id:'phone',name:'Phone',updatedAt:1,plugins:{updatedAt:{enabled:true}}}}}};
    const remote={DEVICE_MANAGEMENT:{presets:{phone:[{id:'phone',name:'Phone',updatedAt:2,plugins:{updatedAt:{enabled:true}}}]}}};
    assert.deepEqual(conflictSections(local,remote,{},{}),[]);
    remote.DEVICE_MANAGEMENT.presets.phone[0].plugins.updatedAt.enabled=false;
    const sections=conflictSections(local,remote,{},{});
    assert.equal(sections.length,1);assert.equal(sections[0].id,'preset:phone:phone');
    assert.ok(sections[0].differences.some(diff=>diff.path.join('.')==='plugins.updatedAt.enabled'));
});

test('preset additions and removals have one source section and all-source selection retains the source order',()=>{
    const local=config([{id:'keep',name:'Keep'}]);
    const remote=config([{id:'new',name:'New'},{id:'keep',name:'Keep'}]);
    local.DEVICE_MANAGEMENT.defaultPresets.phone='keep';remote.DEVICE_MANAGEMENT.defaultPresets.phone='keep';
    for (const [a,b] of [[local,remote],[remote,local]]) {
        const choices=new ConfigConflictChoices('single-change',a,b);choices.setFiles({},{});
        assert.deepEqual(choices.sections.map(section=>section.id),['preset:phone:new']);
        choices.selectAll('incoming');assert.deepEqual(choices.result().value,b);
        choices.selectAll('local');assert.deepEqual(choices.result().value,a);
    }
});
test('on-demand choices resolve as one setting row without touching plugin records',()=>{
    const local={ON_DEMAND:{plugins:['a'],ribbon:true,views:true,menus:true},Plugins:[{id:'a',enabled:true}]};
    const remote={ON_DEMAND:{plugins:['b'],ribbon:false,views:true,menus:true},Plugins:[{id:'a',enabled:true}]};
    const choices=new ConfigConflictChoices('conflict',local,remote);choices.setFiles({},{});
    choices.selectItem({kind:'field',id:'ON_DEMAND'},'incoming');
    const value=choices.result().value;
    assert.deepEqual(value.ON_DEMAND,remote.ON_DEMAND);
    assert.deepEqual(value.Plugins,local.Plugins);
});

test('an inline Ribbon choice keeps its identity across reordering and leaves other rows local', () => {
    const local = { RIBBON_SETTINGS: [{ bpmUniqueId: 'x', visible: true }, { bpmUniqueId: 'y', visible: false }] };
    const remote = { RIBBON_SETTINGS: [{ bpmUniqueId: 'y', visible: true }, { bpmUniqueId: 'x', visible: false }] };
    const choices = new ConfigConflictChoices('ribbon', local, remote);
    choices.setFiles({}, {});
    const x = { kind: 'path', id: 'settings', path: ['RIBBON_SETTINGS', '@x'] };
    const y = { kind: 'path', id: 'settings', path: ['RIBBON_SETTINGS', '@y'] };
    choices.selectItem(x, 'incoming');
    assert.equal(choices.itemSide(x), 'incoming');
    assert.equal(choices.itemSide(y), 'local');
    assert.deepEqual(choices.itemValue(x), { bpmUniqueId: 'x', visible: false });
    assert.deepEqual(choices.result().value.RIBBON_SETTINGS,
        [{ bpmUniqueId: 'x', visible: false }, { bpmUniqueId: 'y', visible: false }]);
    assert.equal(local.RIBBON_SETTINGS[0].visible, true);
    choices.selectItem(x, 'local');
    assert.deepEqual(choices.result().value, local);
});
