import React, { useState, useEffect } from 'react';
import { PluginEngine } from '../managers/PluginEngine';

const ExtensionSlot = ({ name, context = {}, className = '' }) => {
    const [components, setComponents] = useState(() => PluginEngine.getComponents(name));

    useEffect(() => {
        const unsubscribe = PluginEngine.subscribe(name, () => {
            setComponents(PluginEngine.getComponents(name));
        });
        return () => unsubscribe();
    }, [name]);

    if (components.length === 0) {
        return null;
    }

    return (
        <div className={`flex items-center gap-2 plugin-slot-${name} ${className}`}>
            {components.map((Component, index) => (
                <Component key={index} {...context} />
            ))}
        </div>
    );
};

export default ExtensionSlot;
