const { useState, useEffect, useCallback } = React;
function PageMessaging({ toast }) {
  const [status,setStatus]=useState(null);
  const [error,setError]=useState('');
  const load=useCallback(async()=>{try{const r=await fetch('/api/integrations/status',{credentials:'same-origin'});if(!r.ok)throw Error('Integration status unavailable');setStatus(await r.json());setError('');}catch(e){setError(e.message);}},[]);
  useEffect(()=>{load();const timer=setInterval(load,60000);return()=>clearInterval(timer);},[load]);
  const cards=[
    {id:'buzz',name:'Buzz and agents',description:'Submit instructions, review approval requests, and receive Steward replies in the private steward-control channel.'},
    {id:'steward',name:'Steward',description:'Tracks task execution, approval gates, progress and completion. Buzz commands and task replies share the same thread.'},
    {id:'incidentHub',name:'Incident Hub',description:'Detects incidents and records recovery. Eligible incidents are routed through GitHub to Steward; recovery evidence closes the loop.'},
    {id:'bookstack',name:'BookStack',description:'Optional read-only wiki ingestion. Configure its API credentials to enable scheduled sync.'},
    {id:'discord',name:'Discord project bots',description:'Optional legacy project chat. Core repository and issue synchronization do not depend on Discord.'},
    {id:'registryCleanup',name:'Registry cleanup',description:'Optional Azure/GCP cleanup. Explicit identities, resource allowlists and human approval are required.'},
    {id:'awsCloud',name:'AWS knowledge',description:'Optional host-run read-only cloud inventory collector.'},
    {id:'azureCloud',name:'Azure knowledge',description:'Optional host-run read-only cloud inventory collector.'},
    {id:'gcpCloud',name:'GCP knowledge',description:'Optional host-run read-only cloud inventory collector.'},
    {id:'telegram',name:'Telegram companion',description:'The existing Steward bot relays allowed commands and approvals through Buzz. It uses the separate Telegram bridge, not a Hermes chat channel.'},
  ];
  return <div className="page">
    <PageHead eyebrow="Workspace" title="Integrations" sub="Incident Hub, GitHub Actions, Buzz and Steward share one work loop.">
      <button className="btn btn-ghost" onClick={load}><Icon name="refresh" size={16}/>Refresh</button>
    </PageHead>
    {error&&<div className="card" role="alert">{error}</div>}
    <div className="card" style={{marginBottom:20}}><h2>How work moves</h2><p>Incident Hub detects an incident → GitHub records the issue and CI evidence → Steward prepares and tracks the work ↔ Buzz carries instructions, approvals and results.</p><p>GitHub Actions reports verification and recovery. Automatic closure requires matching recovery evidence; a connection check does not approve or start work.</p></div>
    <div className="grid cols-2">{cards.map(c=>{const ready=!error&&status?.[c.id]?.connected;return <div className="card" key={c.id}><div className="card-head"><h2>{c.name}</h2><span className={'badge '+(ready?'ok':'warn')}>{error?'Unavailable':!status?'Checking…':ready?'Connected':status?.[c.id]?.configured===false?'Not configured':status?.[c.id]?.connected===undefined?'Configured':'Needs attention'}</span></div><p>{c.description}</p>{c.id==='buzz'&&<p className="muted">Channel access is checked live. Command delivery is verified separately with a round trip.</p>}{c.url&&<a href={c.url} target="_blank" rel="noreferrer">Open {c.name}</a>}</div>})}</div>
    <div className="card" style={{marginTop:20}}><h2>GitHub Actions</h2><p>Issues, CI results, pull requests and recovery evidence remain in GitHub. CI repair and task execution follow their configured scope and approval gates.</p><p className="muted">Chat integrations are optional. Configured collectors must be scheduled separately; configuration is not a freshness check.</p>{status&&<small className="muted">Connection checks: {new Date(status.observedAt).toLocaleString()}</small>}</div>
  </div>;
}
window.PageMessaging=PageMessaging;
