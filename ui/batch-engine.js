// The same workflow runs in both shells. Only process and filesystem operations
// cross the bridge. A workspace is always released, including after cancellation.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./export-args'));
  else root.QTBatchOperation = factory(root.QTExportArgs);
})(globalThis, function (Q) {
  return class BatchOperation {
    constructor(api, options, trial) {
      this.api = api;
      this.options = options;
      this.trial = trial;
      this.id = Array.from(crypto.getRandomValues(new Uint32Array(3))).join('-');
      this.ready = api.batchBegin({
        id: this.id, filePath: Q.batchOutputPath(options), trial,
        preserveTimesFrom: !trial && options.preserveTimes ? options.filePath : null
      });
    }
    async control(action) {
      await this.ready;
      if (this.finished) return;
      await this.api.batchControl({id:this.id, action});
    }
    async run(onSample = () => {}) {
      const dir = await this.ready;
      const sep = this.api.platform === 'win32' ? '\\' : '/';
      const options = this.options;
      const path = name => dir + sep + name;
      const step = args => this.api.batchStep({id:this.id, args:Q.withProgress(args)});
      let target = null, result;
      try {
        if (this.trial) {
          let bytes = 0, seconds = 0, elapsed = 0;
          const frames = [];
          const ranges = Q.trialRanges(options.duration);
          for (const [i, sample] of ranges.entries()) {
            onSample(i+1,ranges.length);
            const output = path('sample-' + i + Q.outputExtFor(options));
            const before = performance.now();
            const encoded = await step(Q.buildArgs({...options,sample},output));
            elapsed += (performance.now() - before)/1000;
            seconds += sample.duration;
            bytes += encoded.bytes;
            // Compare the first decoded video frame at the cut on both sides.
            const original = await step(Q.comparisonFrame(options.filePath,sample.start,path('source-'+i+'.png')));
            const compressed = await step(Q.comparisonFrame(output,0,path('result-'+i+'.png')));
            frames.push({time:sample.start, original:'data:image/png;base64,'+original.image,
              encoded:'data:image/png;base64,'+compressed.image});
          }
          result = {frames, estimate:bytes/seconds*options.duration, speed:seconds/Math.max(0.001,elapsed)};
        } else {
          result = await step(Q.buildArgs(options,path('output'+Q.outputExtFor(options))));
          target = Q.batchOutputPath(options);
        }
      } finally {
        this.finished = true;
        const output = await this.api.batchEnd({id:this.id,target});
        if (result && target) {
          if (!output) throw new Error('已取消');
          result.output = output;
        }
      }
      return result;
    }
  };
});
