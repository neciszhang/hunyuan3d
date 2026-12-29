"""Per-action time warps. Values, clip duration, bindings and loop endpoints stay fixed."""
import bpy
from math import sin, cos, tau, hypot

def retime(rows):
    if not isinstance(rows,list) or not rows:
        raise ValueError("Expected nonempty animation tracks")
    used, report = set(), []
    for row in rows:
        action = bpy.data.actions[row["action"]]
        bone = row.get("bone")
        prefix = 'pose.bones["' + bpy.utils.escape_identifier(bone) + '"].' if bone else ''
        ease, bias = row.get("ease",0), row.get("bias",0)
        if not 0 < hypot(ease,bias) <= .85:
            raise ValueError("Nonzero warp magnitude must be <= 0.85")
        start,end = action.frame_range
        if end <= start:
            raise ValueError("Empty action")
        def remap(frame):
            t = (frame-start)/(end-start)
            return frame + (end-start)*(ease*sin(tau*t)+bias*(1-cos(tau*t)))/tau
        count = 0
        for layer in action.layers:
            for strip in layer.strips:
                for bag in strip.channelbags:
                    for curve in bag.fcurves:
                        if not curve.data_path.startswith(prefix):
                            continue
                        if curve.as_pointer() in used or curve.modifiers or curve.lock or not curve.keyframe_points:
                            raise ValueError("Overlapping or unsupported curve: "+curve.data_path)
                        used.add(curve.as_pointer())
                        points = curve.keyframe_points
                        for point in points:
                            old = point.co.x
                            left,right = point.handle_left.x,point.handle_right.x
                            point.co.x = remap(old)
                            point.handle_left.x,point.handle_right.x = remap(left),remap(right)
                        curve.update()
                        times = [k.co.x for k in points]
                        if any(a>=b for a,b in zip(times,times[1:])):
                            raise ValueError("Keys collapsed")
                        count += 1
        if not count:
            raise ValueError("No matching curves for "+action.name)
        report.append(dict(track=row, curves=count, frames=[start,end],
                           beats=[remap(start+(end-start)*i/4) for i in range(5)]))
    return report

def author(rows):
    """New absolute transform loops for unanimated object pivots."""
    report = []
    for row in rows:
        obj = bpy.context.scene.objects[row['object']]
        if obj.animation_data or obj.constraints or obj.library:
            raise ValueError("Use a local, unanimated, unconstrained pivot")
        if row['name'] in bpy.data.actions:
            raise ValueError("Action name in use")
        channels = row['channels']
        if not channels or set(channels) - {'location','rotation_euler','scale'}:
            raise ValueError("Expected transform channels")
        if 'rotation_euler' in channels and obj.rotation_mode in {'QUATERNION','AXIS_ANGLE'}:
            raise ValueError("Euler pivot required")
        frames = row['frames']
        if len(frames)<3 or not all(type(n) is int for n in frames) or frames != sorted(set(frames)):
            raise ValueError("Use increasing integer frames with at least three keys")
        for path, values in channels.items():
            if len(values)!=len(frames) or values[0]!=values[-1]:
                raise ValueError("Close every loop at its first pose")
            for frame,value in zip(frames,values):
                if len(value)!=3 or not all(abs(x)<1e7 for x in value):
                    raise ValueError("Invalid transform")
                setattr(obj,path,value)
                if not obj.keyframe_insert(data_path=path,frame=frame):
                    raise ValueError("Key insertion failed")
        action = obj.animation_data.action
        action.name = row['name']
        for layer in action.layers:
            for strip in layer.strips:
                for bag in strip.channelbags:
                    for curve in bag.fcurves:
                        for key in curve.keyframe_points:
                            key.interpolation = 'BEZIER'
                            key.handle_left_type = key.handle_right_type = 'AUTO_CLAMPED'
                        curve.update()
        report.append(dict(object=obj.name,action=action.name,frames=frames))
    return report
